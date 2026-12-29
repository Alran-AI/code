/**
 * The governor: one budget and one rate limiter for every role.
 *
 * A pure function decides which of the wanted actions may start now, with which
 * model, and what would have to happen for the others. It never fails a run
 * because of money or weather: it says "not now" and names the event that could
 * change that.
 */

import type { Action, Limits, ModelChoice, Purpose, Usage, Wake } from './events.js';
import { NO_USAGE } from './events.js';
import { addUsage, callsInFlight, endpointOf, modelKey, type EngineState } from './state.js';

export interface EndpointConfig {
  readonly id: string;
  /** Parallel calls the endpoint allows. */
  readonly parallel?: number;
  readonly requestsPerMinute?: number;
}

/** A model a role may use, in order of preference. */
export interface ModelRef {
  readonly model: string;
  readonly endpoint: string;
}

export interface GovernorConfig {
  readonly endpoints: readonly EndpointConfig[];
  /** `default` is used by roles without an entry of their own. */
  readonly roles: Readonly<Record<string, readonly ModelRef[]>>;
  /** Agents that may run at once on this machine. */
  readonly agents: number;
  /** Check commands that may run at once on this machine. */
  readonly checks: number;
  /** Share of every limit that only `prove` actions may use. */
  readonly reserve: number;
}

export const DEFAULT_RESERVE = 0.25;

export interface Started {
  readonly action: Action;
  readonly model?: ModelChoice;
}

export type BlockReason = 'paused' | 'slots' | 'budget' | 'deadline' | 'endpoint' | 'no-model';

export interface Blocked {
  readonly key: string;
  readonly reason: BlockReason;
  readonly detail: string;
  readonly wake?: Wake;
}

export interface Admission {
  readonly start: readonly Started[];
  readonly blocked: readonly Blocked[];
}

export interface BudgetView {
  readonly spent: Usage;
  /** Reserved by actions in flight. */
  readonly reserved: Usage;
  readonly limits: Limits;
  /** Highest used share of any limit, reservations included. 0 without limits. */
  readonly used: number;
  /** True when no further building fits; only the reserve is left. */
  readonly buildingClosed: boolean;
  /** True when nothing fits any more, not even proof. */
  readonly exhausted: boolean;
  /** Whether an action of this size could still start once nothing else runs. */
  fits(estimate: Usage, purpose: Purpose): boolean;
}

export function reservedUsage(state: EngineState): Usage {
  let total = NO_USAGE;
  for (const effect of state.effects.values()) {
    if (effect.status === 'running' && effect.action.model) {
      total = addUsage(total, effect.action.model.estimate);
    }
  }
  return total;
}

function share(used: number, limit: number | null): number {
  if (limit === null) return 0;
  return limit <= 0 ? 1 : used / limit;
}

function usedShare(usage: Usage, limits: Limits): number {
  return Math.max(
    share(usage.usd, limits.usd),
    share(usage.tokens, limits.tokens),
    share(usage.requests, limits.requests),
  );
}

export function budgetView(state: EngineState, config: GovernorConfig, now: number): BudgetView {
  const reserved = reservedUsage(state);
  const used = usedShare(addUsage(state.spent, reserved), state.limits);
  const late = state.limits.deadline !== null && now >= state.limits.deadline;
  return {
    spent: state.spent,
    reserved,
    limits: state.limits,
    used,
    buildingClosed: late || used >= 1 - config.reserve,
    exhausted: used >= 1,
    fits: (estimate, purpose) =>
      !(purpose === 'build' && late) &&
      usedShare(addUsage(state.spent, estimate), state.limits) <= ceilingFor(purpose, config),
  };
}

function ceilingFor(purpose: Purpose, config: GovernorConfig): number {
  return purpose === 'build' ? 1 - config.reserve : 1;
}

/** Decides what may start now. */
export function admit(
  state: EngineState,
  wanted: readonly Action[],
  config: GovernorConfig,
  now: number,
): Admission {
  const start: Started[] = [];
  const blocked: Blocked[] = [];

  const running = [...state.effects.values()].filter((effect) => effect.status === 'running');
  const slots = {
    agent: config.agents - running.filter((effect) => effect.action.slot === 'agent').length,
    check: config.checks - running.filter((effect) => effect.action.slot === 'check').length,
  };
  let committed = addUsage(state.spent, reservedUsage(state));
  const startedOn = new Map<string, number>();

  const ordered = wanted
    .map((action, index) => ({ action, index }))
    .sort((a, b) => (b.action.priority ?? 0) - (a.action.priority ?? 0) || a.index - b.index)
    .map(({ action }) => action);

  for (const action of ordered) {
    const block = (reason: BlockReason, detail: string, wake?: Wake): void => {
      blocked.push({ key: action.key, reason, detail, ...(wake ? { wake } : {}) });
    };
    if (state.control !== 'running' && !(action.urgent && state.control === 'paused')) {
      block('paused', `the run is ${state.control}`);
      continue;
    }
    const slot = action.slot ?? 'light';
    if (slot !== 'light' && slots[slot] <= 0) {
      block('slots', `all ${slot} slots are in use`);
      continue;
    }

    const need = action.model;
    if (!need) {
      if (slot !== 'light') slots[slot] -= 1;
      start.push({ action });
      continue;
    }

    if (need.purpose === 'build' && state.limits.deadline !== null && now >= state.limits.deadline) {
      block('deadline', 'the deadline has passed; only proof and delivery continue');
      continue;
    }
    const after = usedShare(addUsage(committed, need.estimate), state.limits);
    if (after > ceilingFor(need.purpose, config)) {
      block(
        'budget',
        need.purpose === 'build'
          ? 'the rest of the budget is reserved for integration and proof'
          : 'the budget is used up',
      );
      continue;
    }

    const pick = pickModel(state, action, config, now, startedOn);
    if ('blocked' in pick) {
      blocked.push({ key: action.key, ...pick.blocked });
      continue;
    }
    if (slot !== 'light') slots[slot] -= 1;
    committed = addUsage(committed, need.estimate);
    startedOn.set(pick.model.endpoint, (startedOn.get(pick.model.endpoint) ?? 0) + 1);
    start.push({ action, model: pick.model });
  }
  return { start, blocked };
}

function pickModel(
  state: EngineState,
  action: Action,
  config: GovernorConfig,
  now: number,
  startedOn: ReadonlyMap<string, number>,
): { readonly model: ModelChoice } | { readonly blocked: Omit<Blocked, 'key'> } {
  const need = action.model!;
  const configured = config.roles[need.role] ?? config.roles.default ?? [];
  // `avoid` is a wish: with a single model there is nothing else to pick.
  const preferred = configured.filter((ref) => !need.avoid?.includes(ref.model));
  const candidates = preferred.length > 0 ? preferred : configured;

  let first: Omit<Blocked, 'key'> | undefined;
  let earliest: Omit<Blocked, 'key'> | undefined;
  for (const ref of candidates) {
    const refused = state.unusable.get(modelKey(ref));
    const verdict =
      refused === undefined
        ? endpointReady(state, ref.endpoint, config, now, startedOn.get(ref.endpoint) ?? 0)
        : ({ reason: 'no-model', detail: `${ref.model} cannot be used: ${refused}` } as const);
    if (verdict === true) {
      // Reaching an avoided model means the fallback above took us here: the
      // wish for another model could not be honoured. Say so in the choice.
      const selfReview = need.avoid?.includes(ref.model) === true;
      return { model: { role: need.role, model: ref.model, endpoint: ref.endpoint, ...(selfReview ? { selfReview } : {}) } };
    }
    first ??= verdict;
    if (wakeTime(verdict) < wakeTime(earliest)) earliest = verdict;
  }
  return {
    blocked: earliest ??
      first ?? { reason: 'no-model', detail: `no model is configured for the role "${need.role}"` },
  };
}

function wakeTime(blocked: Omit<Blocked, 'key'> | undefined): number {
  const wake = blocked?.wake;
  return wake && 'at' in wake ? wake.at : Number.POSITIVE_INFINITY;
}

function endpointReady(
  state: EngineState,
  id: string,
  config: GovernorConfig,
  now: number,
  justStarted: number,
): true | Omit<Blocked, 'key'> {
  const endpoint = endpointOf(state, id);
  const settings = config.endpoints.find((entry) => entry.id === id);
  const busy = callsInFlight(state, id) + justStarted;

  if (endpoint.health === 'down') {
    const why = `${id} is unreachable`;
    return {
      reason: 'endpoint',
      detail: why,
      wake: { kind: 'probe', at: endpoint.until, endpoint: id, why },
    };
  }
  if (endpoint.health === 'cooling' && endpoint.until > now) {
    const why = `${id} asked us to slow down`;
    return { reason: 'endpoint', detail: why, wake: { kind: 'time', at: endpoint.until, why } };
  }
  const parallel =
    endpoint.health === 'trial'
      ? 1
      : Math.min(settings?.parallel ?? Number.POSITIVE_INFINITY, endpoint.ceiling ?? Number.POSITIVE_INFINITY);
  if (busy >= parallel) {
    return { reason: 'endpoint', detail: `${id} is busy with ${String(busy)} calls` };
  }
  const perMinute = settings?.requestsPerMinute;
  if (perMinute !== undefined) {
    const recent = endpoint.starts.filter((at) => at > now - 60_000);
    if (recent.length + justStarted >= perMinute) {
      const why = `${id} allows ${String(perMinute)} requests per minute`;
      const oldest = recent[0] ?? now;
      return { reason: 'endpoint', detail: why, wake: { kind: 'time', at: oldest + 60_001, why } };
    }
  }
  return true;
}
