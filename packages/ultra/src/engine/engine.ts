/**
 * The engine: runs what a policy asks for, exactly once, inside the limits,
 * across crashes, and sleeps when there is nothing to do.
 *
 * It holds every hard guarantee and knows nothing about planners, workers or
 * reviews. Those are policies: pure functions from state to wanted actions.
 */

import {
  NO_USAGE,
  type Action,
  type EndStatus,
  type EngineEvent,
  type EngineEventBody,
  type InboxMessage,
  type ModelChoice,
  type SettledOutcome,
  type Usage,
  type Wake,
} from './events.js';
import { admit, budgetView, type Blocked, type BudgetView, type GovernorConfig } from './governor.js';
import type {
  Clock,
  EffectReport,
  EndpointProbe,
  Executor,
  Inbox,
  LogStore,
  LostEffect,
  Waker,
} from './ports.js';
import { endpointOf, fold, initialState, isAnswer, type EngineState } from './state.js';

/** What a policy learns. Weather, crashes and restarts are invisible to it. */
export type PolicyEvent =
  | { readonly type: 'created'; readonly at: number; readonly runId: string; readonly input: unknown }
  | {
      readonly type: 'settled';
      readonly at: number;
      readonly action: Action;
      readonly outcome: SettledOutcome;
      readonly usage: Usage;
      readonly model?: string;
    }
  | { readonly type: 'message'; readonly at: number; readonly message: InboxMessage }
  | { readonly type: 'reopened'; readonly at: number };

export interface PolicyView {
  readonly now: number;
  readonly budget: BudgetView;
  /** Keys that are running right now. */
  readonly running: ReadonlySet<string>;
  /** The user has stopped the run: only what is finished can still be handed over. */
  readonly stopping: boolean;
}

export interface Decision {
  /** Everything that should be done or be under way. Known keys are not repeated. */
  readonly actions: readonly Action[];
  /** Keys in flight that are no longer wanted. */
  readonly cancel?: readonly string[];
  /** Events worth waiting for when nothing can start. */
  readonly wakes?: readonly Wake[];
  readonly finish?: { readonly status: EndStatus; readonly reason: string };
}

/** The brain on top of the engine. Both functions must be pure. */
export interface Policy<S> {
  readonly initial: S;
  reduce(state: S, event: PolicyEvent): S;
  decide(state: S, view: PolicyView): Decision;
}

export interface EngineOptions<S> {
  readonly log: LogStore;
  readonly policy: Policy<S>;
  readonly executors: Readonly<Record<string, Executor>>;
  readonly governor: GovernorConfig | (() => GovernorConfig);
  readonly clock: Clock;
  readonly waker: Waker;
  readonly inbox: Inbox;
  readonly probe: EndpointProbe;
  readonly pid?: number;
}

export interface EngineEnd {
  /** `interrupted`: this process was asked to go; the run continues in the next one. */
  readonly status: EndStatus | 'interrupted';
  readonly reason: string;
}

interface InFlight {
  readonly abort: AbortController;
  readonly done: Promise<void>;
}

export class Engine<S> {
  private engine: EngineState = initialState();
  private policy: S;
  private readonly inFlight = new Map<string, InFlight>();
  /** Steps whose result came in while this process drives the run. */
  private readonly answered = new Set<string>();
  /** Reports that arrived and wait to be written by the loop, the only writer. */
  private readonly arrived: { key: string; report: EffectReport | LostEffect; recovered: boolean }[] = [];
  /** Ends the current wait of the loop. */
  private wakeUp: () => void = () => {};

  constructor(private readonly options: EngineOptions<S>) {
    this.policy = options.policy.initial;
    for (const event of options.log.read()) this.absorb(event);
  }

  get state(): EngineState {
    return this.engine;
  }

  get policyState(): S {
    return this.policy;
  }

  /**
   * Drives the run until it ends or `signal` asks this process to go.
   *
   * On `signal` the engine leaves without stopping what is in flight: detached
   * executors keep working and the next supervisor picks their results up.
   */
  async run(signal: AbortSignal = new AbortController().signal): Promise<EngineEnd> {
    if (this.engine.seq === 0) throw new Error('the run has no log; create it first');
    if (this.engine.finished) {
      if (this.options.inbox.list().length === 0) return this.engine.finished;
      this.append({ type: 'run.reopened', reason: 'somebody wrote to it' });
    }
    this.append({ type: 'supervisor.started', pid: this.options.pid ?? 0 });
    this.recover();

    for (;;) {
      if (signal.aborted) return { status: 'interrupted', reason: 'the supervisor was asked to go' };
      this.readInbox();
      this.writeArrived();

      const stopping = this.engine.control === 'stopping';
      if (stopping) await this.cancelAll();

      const now = this.options.clock.now();
      const governor = this.governor();
      const decision = this.options.policy.decide(this.policy, {
        now,
        budget: budgetView(this.engine, governor, now),
        running: new Set(this.inFlight.keys()),
        stopping,
      });
      for (const key of decision.cancel ?? []) this.inFlight.get(key)?.abort.abort();

      if (decision.finish) {
        // Work that nobody waits for any more is cancelled, not abandoned.
        await this.cancelAll();
        return this.finish(decision.finish.status, decision.finish.reason);
      }

      const wanted = decision.actions.filter((action) => {
        const known = this.engine.effects.get(action.key);
        return !known || known.status === 'idle';
      });
      // Whoever stops a run still gets what is finished, but nothing new begins.
      const { start, blocked } = stopping
        ? { start: wanted.filter(({ model, slot }) => !model && (slot ?? 'light') === 'light').map((action) => ({ action, model: undefined })), blocked: [] }
        : admit(this.engine, wanted, governor, now);
      for (const { action, model } of start) this.begin(action, model);
      if (start.length > 0) {
        if (stopping) await this.settleAll();
        continue;
      }
      if (stopping) return this.finish('stopped', 'stopped by the user');

      const wakes = dedupe([
        ...(decision.wakes ?? []),
        ...blocked.flatMap((entry) => (entry.wake ? [entry.wake] : [])),
      ]);
      if (this.inFlight.size === 0 && wakes.length === 0 && this.engine.control === 'running') {
        // After an update the policy may read an old log differently and wait for a result that is
        // already in it, at a place where it could not use it. Then the step is done once more.
        const again = decision.actions.filter(({ key }) => this.engine.effects.get(key)?.status === 'done' && !this.answered.has(key));
        const { start: repeat } = admit(this.engine, again, governor, now);
        for (const { action, model } of repeat) this.begin(action, model);
        if (repeat.length > 0) continue;
        return this.finish('blocked', deadEnd(blocked));
      }
      await this.rest(wakes, signal);
    }
  }

  private governor(): GovernorConfig {
    const { governor } = this.options;
    return typeof governor === 'function' ? governor() : governor;
  }

  private begin(action: Action, model: ModelChoice | undefined): void {
    const run = (this.engine.effects.get(action.key)?.run ?? 0) + 1;
    this.append({ type: 'effect.intent', action, run, ...(model ? { model } : {}) });
    this.launch(action.key, false);
  }

  private append(body: EngineEventBody): void {
    if (body.type === 'effect.result') this.answered.add(body.key);
    this.absorb(this.options.log.append(body, this.options.clock.now()));
  }

  private absorb(event: EngineEvent): void {
    const before = this.engine;
    this.engine = fold(before, event);
    const seen = translate(before, event);
    if (seen) this.policy = this.options.policy.reduce(this.policy, seen);
  }

  /** Settles every effect a previous process left without a result. */
  private recover(): void {
    for (const [key, effect] of this.engine.effects) {
      if (effect.status === 'running') this.launch(key, true);
    }
  }

  private launch(key: string, recovering: boolean): void {
    const effect = this.engine.effects.get(key)!;
    const executor = this.options.executors[effect.action.kind];
    const abort = new AbortController();
    const context = {
      key,
      run: effect.run,
      input: effect.action.input,
      signal: abort.signal,
      ...(effect.model ? { model: effect.model } : {}),
      ...(effect.action.model ? { cap: effect.action.model.estimate } : {}),
    };
    const work = async (): Promise<EffectReport | LostEffect> => {
      if (!executor) {
        return { outcome: { status: 'failed', error: `no executor for "${effect.action.kind}"` } };
      }
      if (!recovering) return executor.start(context);
      return executor.recover ? executor.recover(context) : { lost: true };
    };
    const done = work()
      .catch((error: unknown): EffectReport => ({
        // An executor that throws is a failed action, not a dead run.
        outcome: abort.signal.aborted
          ? { status: 'cancelled' }
          : { status: 'failed', error: error instanceof Error ? error.message : String(error) },
      }))
      .then((report) => {
        this.arrived.push({ key, report, recovered: recovering });
        this.wakeUp();
      });
    this.inFlight.set(key, { abort, done });
  }

  private writeArrived(): void {
    for (;;) {
      const next = this.arrived.shift();
      if (!next) return;
      const { key, report, recovered } = next;
      this.inFlight.delete(key);
      const effect = this.engine.effects.get(key)!;
      if ('lost' in report) {
        const usage = report.usage ?? effect.action.model?.estimate ?? NO_USAGE;
        this.append({ type: 'effect.lost', key, usage });
      } else {
        this.append({
          type: 'effect.result',
          key,
          outcome: report.outcome,
          usage: report.usage ?? NO_USAGE,
          ...(recovered ? { recovered } : {}),
        });
      }
    }
  }

  private readInbox(): void {
    for (const message of this.options.inbox.list()) {
      if (!this.engine.seenMessages.has(message.id)) this.append({ type: 'inbox.received', message });
      this.options.inbox.done(message.id);
    }
  }

  /**
   * Waits for a result, a message, a wake or `signal`, whichever comes first.
   * With nothing in flight this is a rest: no process, no model call.
   */
  private async rest(wakes: readonly Wake[], signal: AbortSignal): Promise<void> {
    const resting = this.inFlight.size === 0;
    if (resting && !this.engine.resting) this.append({ type: 'rest.started', wakes });

    const over = new AbortController();
    const stop = (): void => over.abort();
    signal.addEventListener('abort', stop, { once: true });
    let fired: Wake | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve) => {
          this.wakeUp = resolve;
          if (this.arrived.length > 0 || signal.aborted) resolve();
          over.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
        this.options.inbox.changed(over.signal),
        ...(wakes.length > 0
          ? [
              this.options.waker.wait(wakes, over.signal).then((wake) => {
                fired = wake;
              }),
            ]
          : []),
      ]);
    } finally {
      this.wakeUp = () => {};
      signal.removeEventListener('abort', stop);
      over.abort();
    }
    if (signal.aborted) return;
    if (fired?.kind === 'probe' && endpointOf(this.engine, fired.endpoint).health === 'down') {
      const ok = await this.options.probe.probe(fired.endpoint).catch(() => false);
      this.append({ type: 'endpoint.probed', endpoint: fired.endpoint, ok });
    } else if (fired && resting) {
      this.append({ type: 'rest.ended', by: fired.why });
    }
  }

  private async cancelAll(): Promise<void> {
    for (const { abort } of this.inFlight.values()) abort.abort();
    await this.settleAll();
  }

  private async settleAll(): Promise<void> {
    await Promise.all([...this.inFlight.values()].map(({ done }) => done));
    this.writeArrived();
  }

  private finish(status: EndStatus, reason: string): EngineEnd {
    this.append({ type: 'run.finished', status, reason });
    return { status, reason };
  }
}

/** Turns an engine event into what the policy may know about, if anything. */
function translate(before: EngineState, event: EngineEvent): PolicyEvent | undefined {
  switch (event.type) {
    case 'run.created':
      return { type: 'created', at: event.at, runId: event.runId, input: event.input };
    case 'effect.result': {
      const effect = before.effects.get(event.key);
      if (!effect || effect.status === 'done' || !isAnswer(before, event.outcome)) return undefined;
      return {
        type: 'settled',
        at: event.at,
        action: effect.action,
        outcome: event.outcome,
        usage: event.usage,
        ...(effect.model ? { model: effect.model.model } : {}),
      };
    }
    case 'inbox.received':
      return { type: 'message', at: event.at, message: event.message };
    case 'run.reopened':
      return { type: 'reopened', at: event.at };
    default:
      return undefined;
  }
}

function dedupe(wakes: readonly Wake[]): readonly Wake[] {
  return [...new Map(wakes.map((wake) => [JSON.stringify(wake), wake])).values()];
}

/** Why nothing can go on, in words a person can act on. */
function deadEnd(blocked: readonly Blocked[]): string {
  const reasons = [...new Set(blocked.map((entry) => entry.detail))];
  return reasons.length > 0 ? reasons.join('; ') : 'there is nothing left that could be done';
}

export interface Replayed<S> {
  readonly engine: EngineState;
  readonly policy: S;
}

/** The state of a policy after these events, for whoever only reads the log. `from`: where an earlier reading ended. */
export function replay<S>(policy: Policy<S>, events: readonly EngineEvent[], from?: Replayed<S>): Replayed<S> {
  let engine = from?.engine ?? initialState();
  let state = from ? from.policy : policy.initial;
  for (const event of events) {
    const seen = translate(engine, event);
    engine = fold(engine, event);
    if (seen) state = policy.reduce(state, seen);
  }
  return { engine, policy: state };
}
