/**
 * A deterministic world for the engine: virtual time, a fake model endpoint, a
 * fake repository, and a process that can be killed at any step.
 *
 * What survives a kill lives in `World`. What dies with the process lives in
 * `Machine`. A kill is an exception at a named step; after it, nothing the dead
 * process still had in flight may touch the world.
 */

import {
  Engine,
  type EffectContext,
  type EffectReport,
  type EngineEnd,
  type EngineEvent,
  type EngineEventBody,
  type Executor,
  type GovernorConfig,
  type InboxMessage,
  type Limits,
  type LostEffect,
  type Policy,
  type Wake,
} from '../../src/engine/index.js';

export class Killed extends Error {}

export class World {
  now = 1_000_000;
  readonly log: string[] = [];
  readonly inbox: InboxMessage[] = [];
  /** Commits on the integration branch, by effect key. */
  readonly commits: { key: string; content: string }[] = [];
  /** Results that detached executors left on disk. */
  readonly results = new Map<string, EffectReport>();
  /** Every model call that reached the endpoint, with its time and key. */
  readonly calls: { key: string; at: number }[] = [];
  probes = 0;
  /** What the endpoint does at a given time. */
  weather: (at: number) => 'fine' | 'throttled' | 'outage' = () => 'fine';
  /** Steps taken so far, over all processes. */
  steps = 0;
  killAt: number | undefined;
  readonly trace: string[] = [];

  events(): EngineEvent[] {
    return this.log.map((line) => JSON.parse(line) as EngineEvent);
  }

  create(input: unknown, limits: Partial<Limits> = {}): this {
    const body: EngineEventBody = {
      type: 'run.created',
      runId: 'sim',
      limits: { usd: null, tokens: null, requests: null, deadline: null, ...limits },
      input,
    };
    this.log.push(JSON.stringify({ ...body, seq: 1, at: this.now }));
    return this;
  }
}

interface Timer {
  readonly at: number;
  readonly order: number;
  readonly fire: () => void;
}

/** One supervisor process. */
export class Machine {
  private dead = false;
  private timers: Timer[] = [];
  private order = 0;

  constructor(readonly world: World) {}

  /** A point at which the process can die. */
  step(name: string): void {
    if (this.dead) throw new Killed(name);
    this.world.steps += 1;
    this.world.trace.push(name);
    if (this.world.steps === this.world.killAt) {
      this.dead = true;
      this.timers = [];
      throw new Killed(name);
    }
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer: Timer = {
        at: this.world.now + Math.max(0, ms),
        order: (this.order += 1),
        fire: resolve,
      };
      this.timers.push(timer);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((entry) => entry !== timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /** Fires the next timer. False when nothing is waiting for time to pass. */
  private tick(): boolean {
    const next = [...this.timers].sort((a, b) => a.at - b.at || a.order - b.order)[0];
    if (!next) return false;
    this.timers = this.timers.filter((entry) => entry !== next);
    this.world.now = Math.max(this.world.now, next.at);
    next.fire();
    return true;
  }

  async drive<S>(options: {
    readonly policy: Policy<S>;
    readonly executors: Record<string, Executor>;
    readonly governor: GovernorConfig;
    readonly signal?: AbortSignal;
  }): Promise<{ end: EngineEnd; engine: Engine<S> }> {
    const { world } = this;
    const engine = new Engine<S>({
      ...options,
      clock: { now: () => world.now },
      log: {
        read: () => world.events(),
        append: (body, at) => {
          this.step(`before ${label(body)}`);
          const event = { ...body, seq: world.log.length + 1, at };
          const line = JSON.stringify(event);
          world.log.push(line);
          this.step(`after ${label(body)}`);
          return JSON.parse(line) as EngineEvent;
        },
      },
      waker: {
        wait: async (wakes, signal) => {
          const timed = wakes
            .filter((wake): wake is Extract<Wake, { at: number }> => 'at' in wake)
            .sort((a, b) => a.at - b.at)[0];
          if (!timed) return new Promise<undefined>(() => {});
          await this.sleep(timed.at - world.now, signal);
          return signal.aborted ? undefined : timed;
        },
      },
      inbox: {
        list: () => [...world.inbox],
        done: (id) => {
          this.step('inbox done');
          const index = world.inbox.findIndex((message) => message.id === id);
          if (index >= 0) world.inbox.splice(index, 1);
        },
        changed: () => (world.inbox.length > 0 ? Promise.resolve() : new Promise(() => {})),
      },
      probe: {
        probe: () => {
          world.probes += 1;
          return Promise.resolve(world.weather(world.now) !== 'outage');
        },
      },
    });
    let end: EngineEnd | undefined;
    let failure: unknown;
    engine.run(options.signal).then(
      (value) => {
        end = value;
      },
      (error: unknown) => {
        failure = error ?? new Error('failed');
      },
    );
    for (let idle = 0; idle < 3; ) {
      await new Promise((resolve) => setImmediate(resolve));
      if (failure) throw failure;
      if (end) return { end, engine };
      idle = this.tick() ? 0 : idle + 1;
    }
    throw new Error(`the engine hangs after: ${world.trace.slice(-5).join(' | ')}`);
  }
}

function label(body: EngineEventBody): string {
  if (body.type === 'effect.intent') return `intent ${body.action.key}`;
  if (body.type === 'effect.result' || body.type === 'effect.lost') return `${body.type} ${body.key}`;
  return body.type;
}

/** A detached executor that calls the fake model and leaves its result on disk. */
export function fakeModel(
  machine: Machine,
  answer: (context: EffectContext) => EffectReport['outcome'] = () => ({ status: 'ok', value: null }),
  options: { readonly takesMs?: number; readonly usd?: number } = {},
): Executor {
  const { world } = machine;
  const file = (context: EffectContext): string => `${context.key}#${String(context.run)}`;
  return {
    async start(context) {
      machine.step(`spawn ${context.key}`);
      world.calls.push({ key: context.key, at: world.now });
      const weather = world.weather(world.now);
      let report: EffectReport;
      if (weather === 'throttled') report = { outcome: { status: 'throttled', error: '429' } };
      else if (weather === 'outage') report = { outcome: { status: 'outage', error: 'refused' } };
      else {
        report = {
          outcome: answer(context),
          usage: { usd: options.usd ?? 0.01, tokens: 1000, requests: 1 },
        };
        // The child is detached: its answer reaches the disk whether or not the
        // supervisor lives to read it.
        world.results.set(file(context), report);
      }
      machine.step(`answer ${context.key}`);
      await machine.sleep(options.takesMs ?? 1_000, context.signal);
      machine.step(`report ${context.key}`);
      return context.signal.aborted ? { outcome: { status: 'cancelled' } } : report;
    },
    recover(context): Promise<EffectReport | LostEffect> {
      const report = world.results.get(file(context));
      return Promise.resolve(report ?? { lost: true, usage: { usd: 0, tokens: 0, requests: 0 } });
    },
  };
}

/** Commits with the effect key as trailer, so recovery can find its own commit. */
export function fakeMerge(machine: Machine): Executor {
  const { world } = machine;
  return {
    async start(context) {
      machine.step(`merge ${context.key}`);
      world.commits.push({ key: context.key, content: String(context.input) });
      machine.step(`merged ${context.key}`);
      await Promise.resolve();
      return { outcome: { status: 'ok', value: null } };
    },
    recover(context) {
      return Promise.resolve(
        world.commits.some((commit) => commit.key === context.key)
          ? { outcome: { status: 'ok', value: null } }
          : { lost: true },
      );
    },
  };
}
