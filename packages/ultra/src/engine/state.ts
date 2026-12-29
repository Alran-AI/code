/** The engine's own view of a run: a pure fold over the log. */

import {
  isSettled,
  NO_USAGE,
  type Action,
  type Control,
  type EndStatus,
  type EngineEvent,
  type Limits,
  type ModelChoice,
  type Outcome,
  type SettledOutcome,
  type Usage,
  type Wake,
} from './events.js';

export interface EffectState {
  readonly action: Action;
  readonly status: 'running' | 'idle' | 'done';
  /** How often it was started, including starts that weather or a crash undid. */
  readonly run: number;
  readonly startedAt: number;
  readonly model?: ModelChoice;
  readonly outcome?: SettledOutcome;
}

/**
 * Health of an endpoint.
 *
 * `ok` → `cooling` on a rate limit, until a time.
 * `ok` → `down` on an outage, until a probe succeeds; then `trial`: one call at a
 * time until one succeeds.
 */
export interface EndpointState {
  readonly health: 'ok' | 'cooling' | 'down' | 'trial';
  /** `cooling`: usable again at. `down`: next probe at. */
  readonly until: number;
  /** Throttles or outages in a row without a success between them. */
  readonly strikes: number;
  /** Learned ceiling for parallel calls; `null` until the endpoint pushed back. */
  readonly ceiling: number | null;
  /** Successes since the ceiling last changed. */
  readonly streak: number;
  /** Start times of recent calls, for requests per minute. */
  readonly starts: readonly number[];
  readonly error?: string;
}

export interface EngineState {
  readonly runId: string;
  readonly seq: number;
  readonly createdAt: number;
  readonly limits: Limits;
  readonly control: Control;
  readonly effects: ReadonlyMap<string, EffectState>;
  readonly endpoints: ReadonlyMap<string, EndpointState>;
  /** Models an endpoint refused for good, with its reason. Keyed by `modelKey`. */
  readonly unusable: ReadonlyMap<string, string>;
  readonly spent: Usage;
  readonly spentByRole: ReadonlyMap<string, Usage>;
  /**
   * Every distinct model this run started an effect with, in the order first seen.
   * The effect map only keeps the latest choice per key and a fallback overwrites
   * it, so the log of choices is collected here instead, for whoever reports on a run.
   */
  readonly models: readonly ModelChoice[];
  /** Ids of messages already in the log; a second delivery is ignored. */
  readonly seenMessages: ReadonlySet<string>;
  /** Set while the run rests with nothing in flight. */
  readonly resting?: { readonly since: number; readonly wakes: readonly Wake[] };
  readonly finished?: { readonly status: EndStatus; readonly reason: string; readonly at: number };
}

export const COOLDOWN = Object.freeze({
  firstMs: 5_000,
  maxMs: 15 * 60_000,
  probeFirstMs: 30_000,
  probeMaxMs: 5 * 60_000,
  /** Successes in a row before one more parallel call is tried. */
  growAfter: 5,
});

const HEALTHY: EndpointState = Object.freeze({
  health: 'ok',
  until: 0,
  strikes: 0,
  ceiling: null,
  streak: 0,
  starts: [],
});

export function initialState(): EngineState {
  return {
    runId: '',
    seq: 0,
    createdAt: 0,
    limits: { usd: null, tokens: null, requests: null, deadline: null },
    control: 'running',
    effects: new Map(),
    endpoints: new Map(),
    unusable: new Map(),
    spent: NO_USAGE,
    spentByRole: new Map(),
    models: [],
    seenMessages: new Set(),
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    // Rounded so that long runs do not collect floating point dust.
    usd: Math.round((a.usd + b.usd) * 1e9) / 1e9,
    tokens: a.tokens + b.tokens,
    requests: a.requests + b.requests,
  };
}

function backoff(first: number, max: number, strikes: number): number {
  return Math.min(max, first * 2 ** Math.max(0, strikes - 1));
}

export function modelKey(choice: { readonly endpoint: string; readonly model: string }): string {
  return `${choice.endpoint} ${choice.model}`;
}

/** Two choices are the same model for a role when role, endpoint and model all match. */
function sameModel(a: ModelChoice, b: ModelChoice): boolean {
  return a.role === b.role && a.endpoint === b.endpoint && a.model === b.model;
}

export function endpointOf(state: EngineState, id: string): EndpointState {
  return state.endpoints.get(id) ?? HEALTHY;
}

/** Calls to an endpoint that are in flight right now. */
export function callsInFlight(state: EngineState, endpoint: string): number {
  let count = 0;
  for (const effect of state.effects.values()) {
    if (effect.status === 'running' && effect.model?.endpoint === endpoint) count += 1;
  }
  return count;
}

function withEndpoint(state: EngineState, id: string, next: EndpointState): EngineState {
  return { ...state, endpoints: new Map(state.endpoints).set(id, next) };
}

function charge(state: EngineState, role: string | undefined, usage: Usage): EngineState {
  const next = { ...state, spent: addUsage(state.spent, usage) };
  if (!role) return next;
  const previous = state.spentByRole.get(role) ?? NO_USAGE;
  return { ...next, spentByRole: new Map(state.spentByRole).set(role, addUsage(previous, usage)) };
}

/** What an outcome teaches us about the endpoint that produced it. */
function learn(
  state: EngineState,
  choice: ModelChoice,
  outcome: Outcome,
  at: number,
): EngineState {
  const id = choice.endpoint;
  const endpoint = endpointOf(state, id);
  switch (outcome.status) {
    case 'throttled': {
      // Several calls in flight usually hit the same limit together. Only the
      // first one counts as a strike; the others report the same event.
      const repeat = endpoint.health === 'cooling' && endpoint.until > at;
      const strikes = repeat ? endpoint.strikes : endpoint.strikes + 1;
      const parallel = callsInFlight(state, id) + 1;
      const until = outcome.retryAt ?? at + backoff(COOLDOWN.firstMs, COOLDOWN.maxMs, strikes);
      return withEndpoint(state, id, {
        ...endpoint,
        health: 'cooling',
        until: Math.max(until, repeat ? endpoint.until : at + 1_000),
        strikes,
        ceiling: repeat && endpoint.ceiling !== null
          ? endpoint.ceiling
          : Math.max(1, Math.floor(parallel / 2)),
        streak: 0,
        error: outcome.error,
      });
    }
    case 'outage': {
      const repeat = endpoint.health === 'down';
      const strikes = repeat ? endpoint.strikes : endpoint.strikes + 1;
      return withEndpoint(state, id, {
        ...endpoint,
        health: 'down',
        until: repeat
          ? endpoint.until
          : at + backoff(COOLDOWN.probeFirstMs, COOLDOWN.probeMaxMs, strikes),
        strikes,
        streak: 0,
        error: outcome.error,
      });
    }
    case 'unusable':
      return {
        ...state,
        unusable: new Map(state.unusable).set(modelKey(choice), outcome.error),
      };
    case 'cancelled':
      return state;
    default: {
      // Any real answer proves the endpoint works, even one the policy dislikes.
      const grow =
        endpoint.ceiling !== null && endpoint.streak + 1 >= COOLDOWN.growAfter;
      const { error: _gone, ...rest } = endpoint;
      return withEndpoint(state, id, {
        ...rest,
        // A late answer from before a throttle must not end the cooldown early.
        health: endpoint.health === 'cooling' && endpoint.until > at ? 'cooling' : 'ok',
        strikes: 0,
        ceiling: grow ? (endpoint.ceiling ?? 0) + 1 : endpoint.ceiling,
        streak: grow ? 0 : endpoint.streak + 1,
      });
    }
  }
}

/**
 * Whether an outcome ends its action for good.
 *
 * Stopping the run cancels everything in flight, but nobody decided against that
 * work: after a resume it starts again. Only a cancellation the policy asked for
 * is final.
 */
export function isAnswer(state: EngineState, outcome: Outcome): outcome is SettledOutcome {
  return isSettled(outcome) && !(outcome.status === 'cancelled' && state.control === 'stopping');
}

function setEffect(state: EngineState, key: string, effect: EffectState): EngineState {
  return { ...state, effects: new Map(state.effects).set(key, effect) };
}

export function fold(state: EngineState, event: EngineEvent): EngineState {
  const next = apply({ ...state, seq: event.seq }, event);
  // Anything but bookkeeping ends a rest.
  if (next.resting && event.type !== 'rest.started' && event.type !== 'endpoint.probed') {
    const { resting: _over, ...awake } = next;
    return awake;
  }
  return next;
}

function apply(state: EngineState, event: EngineEvent): EngineState {
  switch (event.type) {
    case 'run.created':
      return { ...state, runId: event.runId, createdAt: event.at, limits: event.limits };

    case 'effect.intent': {
      const { model } = event;
      const remembered = model && !state.models.some((used) => sameModel(used, model))
        ? { ...state, models: [...state.models, model] }
        : state;
      const next = setEffect(remembered, event.action.key, {
        action: event.action,
        status: 'running',
        run: event.run,
        startedAt: event.at,
        ...(model ? { model } : {}),
      });
      if (!model) return next;
      const endpoint = endpointOf(next, model.endpoint);
      return withEndpoint(next, model.endpoint, {
        ...endpoint,
        // A cooldown that has passed is over as soon as somebody calls again.
        health: endpoint.health === 'cooling' ? 'ok' : endpoint.health,
        starts: [...endpoint.starts.filter((start) => start > event.at - 60_000), event.at],
      });
    }

    case 'effect.result': {
      const effect = state.effects.get(event.key);
      if (!effect || effect.status === 'done') return state;
      let next = setEffect(
        state,
        event.key,
        isAnswer(state, event.outcome)
          ? { ...effect, status: 'done', outcome: event.outcome }
          : { ...effect, status: 'idle' },
      );
      next = charge(next, effect.model?.role, event.usage);
      return effect.model ? learn(next, effect.model, event.outcome, event.at) : next;
    }

    case 'effect.lost': {
      const effect = state.effects.get(event.key);
      if (!effect || effect.status === 'done') return state;
      return charge(
        setEffect(state, event.key, { ...effect, status: 'idle' }),
        effect.model?.role,
        event.usage,
      );
    }

    case 'endpoint.probed': {
      const endpoint = endpointOf(state, event.endpoint);
      if (endpoint.health !== 'down') return state;
      if (event.ok) return withEndpoint(state, event.endpoint, { ...endpoint, health: 'trial' });
      const strikes = endpoint.strikes + 1;
      return withEndpoint(state, event.endpoint, {
        ...endpoint,
        strikes,
        until: event.at + backoff(COOLDOWN.probeFirstMs, COOLDOWN.probeMaxMs, strikes),
      });
    }

    case 'inbox.received': {
      const { message } = event;
      const next = { ...state, seenMessages: new Set(state.seenMessages).add(message.id) };
      switch (message.kind) {
        case 'pause':
          return { ...next, control: 'paused' };
        case 'stop':
          return { ...next, control: 'stopping' };
        case 'resume':
          return revive({ ...next, control: 'running' });
        case 'limits':
          return { ...next, limits: { ...next.limits, ...(message.body as Partial<Limits>) } };
        default:
          return next;
      }
    }

    case 'rest.started':
      return { ...state, resting: { since: event.at, wakes: event.wakes } };

    case 'run.finished':
      return {
        ...state,
        finished: { status: event.status, reason: event.reason, at: event.at },
      };

    case 'run.reopened': {
      const { finished: _over, ...open } = state;
      return revive({ ...open, control: 'running' });
    }

    case 'supervisor.started':
    case 'rest.ended':
      return state;
  }
}

/** A person said "go on": give models that looked broken another chance. */
function revive(state: EngineState): EngineState {
  return { ...state, unusable: new Map() };
}

export function foldAll(events: Iterable<EngineEvent>): EngineState {
  let state = initialState();
  for (const event of events) state = fold(state, event);
  return state;
}
