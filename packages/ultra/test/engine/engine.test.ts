import { describe, expect, it } from 'vitest';
import {
  type Action,
  type EngineEvent,
  type EngineEventBody,
  type EndStatus,
  type GovernorConfig,
  type ModelChoice,
  type Policy,
  type PolicyView,
  type SettledOutcome,
  foldAll,
} from '../../src/engine/index.js';
import { fakeMerge, fakeModel, Killed, Machine, World } from './sim.js';

const ESTIMATE = { usd: 0.05, tokens: 5000, requests: 1 };

const GOVERNOR: GovernorConfig = {
  endpoints: [{ id: 'pool' }],
  roles: { default: [{ model: 'cheap', endpoint: 'pool' }] },
  agents: 3,
  checks: 1,
  reserve: 0.25,
};

interface PlanState {
  readonly leaves: readonly { id: string; needs: readonly string[] }[];
  readonly settled: Readonly<Record<string, SettledOutcome>>;
  readonly steers: number;
}

/** work → merge per leaf, then one proof over everything. */
const policy: Policy<PlanState> = {
  initial: { leaves: [], settled: {}, steers: 0 },
  reduce(state, event) {
    if (event.type === 'created') return { ...state, leaves: event.input as PlanState['leaves'] };
    if (event.type === 'message') return { ...state, steers: state.steers + 1 };
    if (event.type === 'settled') {
      return { ...state, settled: { ...state.settled, [event.action.key]: event.outcome } };
    }
    return state;
  },
  decide(state) {
    const ok = (key: string): boolean => state.settled[key]?.status === 'ok';
    const actions: Action[] = [];
    for (const leaf of state.leaves) {
      if (!leaf.needs.every((need) => ok(`merge:${need}`))) continue;
      if (!ok(`work:${leaf.id}`)) actions.push(work(leaf.id));
      else actions.push({ key: `merge:${leaf.id}`, kind: 'merge', input: leaf.id });
    }
    if (state.leaves.every((leaf) => ok(`merge:${leaf.id}`))) {
      actions.push({
        key: 'proof',
        kind: 'model',
        input: null,
        slot: 'agent',
        model: { role: 'judge', purpose: 'prove', estimate: ESTIMATE },
      });
    }
    return ok('proof')
      ? { actions: [], finish: { status: 'succeeded', reason: 'all proven' } }
      : { actions };
  },
};

function work(id: string, estimate = ESTIMATE): Action {
  return {
    key: `work:${id}`,
    kind: 'model',
    input: id,
    slot: 'agent',
    model: { role: 'worker', purpose: 'build', estimate },
  };
}

const LEAVES: PlanState['leaves'] = [
  { id: 'a', needs: [] },
  { id: 'b', needs: [] },
  { id: 'c', needs: ['a'] },
  { id: 'd', needs: ['a', 'b'] },
];

/** Restarts the supervisor after every kill, like systemd or the user would. */
async function drive(world: World, governor = GOVERNOR, only: Policy<PlanState> = policy) {
  for (let restarts = 0; restarts < 5; restarts += 1) {
    const machine = new Machine(world);
    try {
      return await machine.drive({
        policy: only,
        governor,
        executors: { model: fakeModel(machine), merge: fakeMerge(machine) },
      });
    } catch (error) {
      if (!(error instanceof Killed)) throw error;
    }
  }
  throw new Error('killed too often');
}

/** What must be equal whatever happened on the way. */
function outcome(world: World, end: { status: string; reason: string }) {
  const state = foldAll(world.events());
  return {
    end: { status: end.status, reason: end.reason },
    effects: [...state.effects].map(([key, effect]) => [key, effect.status, effect.outcome]).sort(),
    commits: world.commits.map((commit) => commit.key).sort(),
  };
}

describe('a killed supervisor', () => {
  it('ends in the same state as an undisturbed one, whichever step it dies at', async () => {
    const calm = new World().create(LEAVES);
    const { end } = await drive(calm);
    const expected = outcome(calm, end);
    expect(end.status).toBe('succeeded');
    expect(expected.commits).toEqual(['merge:a', 'merge:b', 'merge:c', 'merge:d']);
    expect(calm.steps).toBeGreaterThan(50);

    for (let step = 1; step <= calm.steps; step += 1) {
      const world = new World().create(LEAVES);
      world.killAt = step;
      const result = await drive(world);
      expect(outcome(world, result.end), `killed at step ${String(step)}`).toEqual(expected);
      // The answer of a detached worker is never paid for a second time.
      const paid = [...world.results.keys()].map((file) => file.split('#')[0]);
      expect(new Set(paid).size, `paid twice at step ${String(step)}`).toBe(paid.length);
    }
  });

  it('takes a message once, whichever step it dies at', async () => {
    const start = (): World => {
      const world = new World().create(LEAVES);
      world.inbox.push({ id: 'm1', kind: 'steer', body: 'hello' });
      return world;
    };
    const calm = start();
    await drive(calm);
    for (let step = 1; step <= calm.steps; step += 1) {
      const world = start();
      world.killAt = step;
      const { engine } = await drive(world);
      expect(engine.policyState.steers).toBe(1);
      expect(world.inbox).toEqual([]);
    }
  });

  it('charges a call that vanished at its reservation', async () => {
    const world = new World().create([{ id: 'a', needs: [] }]);
    const first = new Machine(world);
    const silent = { start: () => new Promise<never>(() => first.step('called')) };
    world.killAt = 4;
    await expect(
      first.drive({ policy, governor: GOVERNOR, executors: { model: silent, merge: fakeMerge(first) } }),
    ).rejects.toThrow(Killed);
    const second = new Machine(world);
    const { engine } = await second.drive({
      policy,
      governor: GOVERNOR,
      executors: { model: { start: fakeModel(second).start }, merge: fakeMerge(second) },
    });
    expect(engine.state.spentByRole.get('worker')?.usd).toBeCloseTo(0.05 + 0.01);
  });
});

describe('weather', () => {
  it('makes no model call during an hour of outage and then goes on by itself', async () => {
    const world = new World().create(LEAVES);
    const begin = world.now + 500;
    const over = begin + 3_600_000;
    world.weather = (at) => (at >= begin && at < over ? 'outage' : 'fine');
    const { end } = await drive(world);
    expect(end.status).toBe('succeeded');
    // Answers of a and b land after the outage began; the next call discovers it.
    const during = world.calls.filter((call) => call.at >= begin && call.at < over);
    expect(during.length).toBeLessThanOrEqual(3);
    const discovery = Math.max(...during.map((call) => call.at));
    expect(discovery).toBeLessThan(begin + 5_000);
    expect(world.probes).toBeGreaterThan(5);
    expect(world.probes).toBeLessThan(20);
    expect(world.calls.filter((call) => call.at >= over)[0]!.at).toBeLessThan(over + 6 * 60_000);
  });

  it('knows about an outage after a restart without calling again', async () => {
    const world = new World().create(LEAVES);
    world.weather = (at) => (at < 1_000_000 + 600_000 ? 'outage' : 'fine');
    world.killAt = 14;
    const { end } = await drive(world);
    expect(end.status).toBe('succeeded');
    expect(world.calls.filter((call) => call.at < 1_600_000).length).toBeLessThanOrEqual(2);
  });

  it('backs off on a rate limit, uses fewer parallel calls, and uses up no attempt', async () => {
    const world = new World().create(LEAVES);
    world.weather = (at) => (at < 1_000_000 + 60_000 ? 'throttled' : 'fine');
    const { end, engine } = await drive(world);
    expect(end.status).toBe('succeeded');
    expect(world.calls.filter((call) => call.at < 1_060_000).length).toBeLessThan(8);
    expect(engine.state.endpoints.get('pool')!.ceiling).not.toBeNull();
    expect(engine.state.spent.usd).toBeCloseTo(0.05);
  });

  it('honours the reset time an endpoint names', async () => {
    const world = new World().create([{ id: 'a', needs: [] }]);
    const machine = new Machine(world);
    let first = true;
    const model = fakeModel(machine);
    await machine.drive({
      policy,
      governor: GOVERNOR,
      executors: {
        merge: fakeMerge(machine),
        model: {
          start: (context) => {
            if (!first) return model.start(context);
            first = false;
            return Promise.resolve({
              outcome: { status: 'throttled', error: '429', retryAt: 1_000_000 + 7_200_000 },
            });
          },
        },
      },
    });
    expect(world.calls[0]!.at).toBe(1_000_000 + 7_200_000);
  });

  it('respects requests per minute', async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({ id: `l${String(index)}`, needs: [] }));
    const world = new World().create(many);
    await drive(world, { ...GOVERNOR, agents: 12, endpoints: [{ id: 'pool', requestsPerMinute: 5 }] });
    for (const { at } of world.calls) {
      const window = world.calls.filter((call) => call.at >= at && call.at < at + 60_000);
      expect(window.length).toBeLessThanOrEqual(5);
    }
  });

  it('moves to the next model when one is refused, and asks a person when none is left', async () => {
    const roles = { default: [{ model: 'gone', endpoint: 'pool' }, { model: 'cheap', endpoint: 'pool' }] };
    const run = async (refused: readonly string[]) => {
      const world = new World().create([{ id: 'a', needs: [] }]);
      const machine = new Machine(world);
      const model = fakeModel(machine);
      return machine.drive({
        policy,
        governor: { ...GOVERNOR, roles },
        executors: {
          merge: fakeMerge(machine),
          model: {
            start: (context) =>
              refused.includes(context.model!.model)
                ? Promise.resolve({ outcome: { status: 'unusable', error: 'unknown model' } })
                : model.start(context),
          },
        },
      });
    };
    expect((await run(['gone'])).end.status).toBe('succeeded');
    const { end } = await run(['gone', 'cheap']);
    expect(end.status).toBe('blocked');
    expect(end.reason).toContain('unknown model');
  });
});

describe('limits', () => {
  it('never starts more than the limit allows, reservations included', async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ id: `l${String(index)}`, needs: [] }));
    const world = new World().create(many, { usd: 0.4 });
    const { end, engine } = await drive(world, { ...GOVERNOR, agents: 10 });
    expect(end.status).toBe('blocked');
    expect(end.reason).toContain('reserved');
    // Building stops at 75 %, minus what one more reservation would have taken.
    expect(engine.state.spent.usd).toBeLessThanOrEqual(0.3);
    expect(engine.state.spent.usd).toBeGreaterThan(0.2);
  });

  it('lets proof use the reserve that building may not touch', () => {
    const world = new World().create([], { usd: 1 });
    const state = { ...foldAll(world.events()), spent: { usd: 0.8, tokens: 0, requests: 0 } };
    return import('../../src/engine/index.js').then(({ admit, budgetView }) => {
      const proof: Action = { ...work('p'), key: 'p', model: { ...work('p').model!, purpose: 'prove' } };
      const { start, blocked } = admit(state, [work('b'), proof], GOVERNOR, 0);
      expect(start.map(({ action }) => action.key)).toEqual(['p']);
      expect(blocked.map((entry) => entry.reason)).toEqual(['budget']);
      const view = budgetView(state, GOVERNOR, 0);
      expect(view.buildingClosed).toBe(true);
      expect(view.fits(ESTIMATE, 'build')).toBe(false);
      expect(view.fits(ESTIMATE, 'prove')).toBe(true);
    });
  });

  it('continues a dead end after the limit was raised', async () => {
    const world = new World().create([{ id: 'a', needs: [] }], { usd: 0.01 });
    expect((await drive(world)).end.status).toBe('blocked');
    const seq = world.log.length;
    world.log.push(JSON.stringify({ type: 'run.reopened', reason: 'more money', seq: seq + 1, at: world.now }));
    world.inbox.push({ id: 'l', kind: 'limits', body: { usd: 5 } });
    expect((await drive(world)).end.status).toBe('succeeded');
  });
});

describe('people', () => {
  it('pauses without losing what is in flight and resumes on request', async () => {
    const world = new World().create(LEAVES);
    world.inbox.push({ id: 'p', kind: 'pause' });
    const machine = new Machine(world);
    const running = machine.drive({
      policy,
      governor: GOVERNOR,
      executors: { model: fakeModel(machine), merge: fakeMerge(machine) },
    });
    await expect(running).rejects.toThrow('hangs');
    expect(world.calls).toEqual([]);
    world.inbox.push({ id: 'r', kind: 'resume' });
    expect((await drive(world)).end.status).toBe('succeeded');
  });

  it('stops, and picks the cancelled work up again after a reopen', async () => {
    const world = new World().create(LEAVES);
    const machine = new Machine(world);
    const model = fakeModel(machine);
    const { end } = await machine.drive({
      policy,
      governor: GOVERNOR,
      executors: {
        merge: fakeMerge(machine),
        model: {
          start: (context) => {
            if (context.key === 'work:c') world.inbox.push({ id: 's', kind: 'stop' });
            return model.start(context);
          },
        },
      },
    });
    expect(end.status).toBe('stopped');
    world.log.push(
      JSON.stringify({ type: 'run.reopened', reason: 'go on', seq: world.log.length + 1, at: world.now }),
    );
    const { end: later } = await drive(world);
    expect(later.status).toBe('succeeded');
    expect(world.commits).toHaveLength(4);
  });
});

describe('the loop', () => {
  it('cancels work the policy no longer wants', async () => {
    const world = new World().create([]);
    const machine = new Machine(world);
    const racing: Policy<{ winner?: string }> = {
      initial: {},
      reduce: (state, event) =>
        event.type === 'settled' && event.outcome.status === 'ok'
          ? { winner: state.winner ?? event.action.key }
          : state,
      decide: (state, view: PolicyView) =>
        state.winner
          ? view.running.size > 0
            ? { actions: [], cancel: [...view.running] }
            : { actions: [], finish: { status: 'succeeded' as EndStatus, reason: state.winner } }
          : { actions: [work('slow'), { ...work('fast'), kind: 'quick' }] },
    };
    const { end, engine } = await machine.drive({
      policy: racing,
      governor: GOVERNOR,
      executors: {
        model: fakeModel(machine, undefined, { takesMs: 900_000 }),
        quick: fakeModel(machine, undefined, { takesMs: 10 }),
      },
    });
    expect(end.reason).toBe('work:fast');
    expect(engine.state.effects.get('work:slow')!.outcome!.status).toBe('cancelled');
    expect(world.now).toBeLessThan(1_010_000);
  });

  it('turns an executor that throws into a failed action, not a dead run', async () => {
    const world = new World().create([]);
    const machine = new Machine(world);
    const once: Policy<string | undefined> = {
      initial: undefined,
      reduce: (state, event) =>
        event.type === 'settled' && event.outcome.status === 'failed' ? event.outcome.error : state,
      decide: (state) =>
        state === undefined
          ? { actions: [{ key: 'x', kind: 'boom', input: null }] }
          : { actions: [], finish: { status: 'partial', reason: state } },
    };
    const { end } = await machine.drive({
      policy: once,
      governor: GOVERNOR,
      executors: { boom: { start: () => Promise.reject(new Error('disk on fire')) } },
    });
    expect(end).toMatchObject({ status: 'partial', reason: 'disk on fire' });
  });

  it('repeats a step when a newer version cannot use the old result, instead of ending there', async () => {
    const step = (key: string): Action => ({ key, kind: 'note', input: null });
    /** Takes the steps in this order only; a result out of turn is overheard. */
    const inOrder = (keys: readonly string[]): Policy<number> => ({
      initial: 0,
      reduce: (at, event) => (event.type === 'settled' && event.action.key === keys[at] ? at + 1 : at),
      decide: (at) => (at === keys.length ? { actions: [], finish: { status: 'succeeded', reason: 'done' } } : { actions: [step(keys[at]!)] }),
    });
    const world = new World().create([]);
    const done: string[] = [];
    const executors = {
      note: {
        start: ({ key }: { key: string }) => {
          done.push(key);
          return Promise.resolve({ outcome: { status: 'ok' as const, value: null } });
        },
      },
    };
    await new Machine(world).drive({ policy: inOrder(['build']), governor: GOVERNOR, executors });
    // The end of the first version is not part of the story.
    world.log.pop();
    const { end } = await new Machine(world).drive({ policy: inOrder(['plan', 'build']), governor: GOVERNOR, executors });
    expect(end).toMatchObject({ status: 'succeeded' });
    expect(done).toEqual(['build', 'plan', 'build']);
  });

  it('says why it is stuck instead of waiting forever', async () => {
    const world = new World().create([]);
    const machine = new Machine(world);
    const nothing: Policy<null> = { initial: null, reduce: () => null, decide: () => ({ actions: [] }) };
    const { end } = await machine.drive({ policy: nothing, governor: GOVERNOR, executors: {} });
    expect(end).toMatchObject({ status: 'blocked', reason: 'there is nothing left that could be done' });
  });
});

describe('the models a run used', () => {
  const LIMITS = { usd: null, tokens: null, requests: null, deadline: null };
  const event = (seq: number, body: EngineEventBody): EngineEvent => ({ ...body, seq, at: 1_700_000_000_000 + seq });
  const intent = (seq: number, key: string, model?: ModelChoice): EngineEvent =>
    event(seq, { type: 'effect.intent', action: { key, kind: 'model', input: null }, run: 1, ...(model ? { model } : {}) });

  it('collects every distinct model, with its role, in the order first seen', () => {
    const state = foldAll([
      event(1, { type: 'run.created', runId: 'r1', limits: LIMITS, input: null }),
      intent(2, 'build/a/1/work', { role: 'worker', model: 'one', endpoint: 'pool' }),
      intent(3, 'build/b/1/work', { role: 'worker', model: 'one', endpoint: 'pool' }),
      intent(4, 'build/b/2/work', { role: 'worker', model: 'two', endpoint: 'pool' }),
      intent(5, 'review/a', { role: 'judge', model: 'reviewer', endpoint: 'other' }),
      intent(6, 'build/c/1/work'),
    ]);
    expect(state.models).toEqual([
      { role: 'worker', model: 'one', endpoint: 'pool' },
      { role: 'worker', model: 'two', endpoint: 'pool' },
      { role: 'judge', model: 'reviewer', endpoint: 'other' },
    ]);
  });

  it('records only what the log says: no capability is guessed from a model name', () => {
    const state = foldAll([
      event(1, { type: 'run.created', runId: 'r1', limits: LIMITS, input: null }),
      intent(2, 'build/a/1/work', { role: 'worker', model: 'gpt-5.6-terra', endpoint: 'pool' }),
    ]);
    const [only] = state.models;
    expect(only).toBeDefined();
    // A choice is role, model and endpoint, and nothing else. The log holds no
    // capability signal, so a run never claims to know what a model can do.
    expect(Object.keys(only!).sort()).toEqual(['endpoint', 'model', 'role']);
    expect('capability' in only!).toBe(false);
  });
});
