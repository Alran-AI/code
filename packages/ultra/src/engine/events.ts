/**
 * The event log of a run: the only source of truth.
 *
 * Every other view (budget, board, report, "what are you doing?") is a fold over
 * these events, so two surfaces can never disagree about a run and a restart
 * knows exactly what the dead process knew. Events are plain JSON: what is not
 * in here did not happen.
 */

/** What a model call used. Money is what the provider charged, or an estimate marked as such. */
export interface Usage {
  readonly usd: number;
  readonly tokens: number;
  readonly requests: number;
}

export const NO_USAGE: Usage = Object.freeze({ usd: 0, tokens: 0, requests: 0 });

/** Limits of a run. `null` means the user chose to have no limit of this kind. */
export interface Limits {
  readonly usd: number | null;
  readonly tokens: number | null;
  readonly requests: number | null;
  /** Epoch milliseconds after which no new building starts. */
  readonly deadline: number | null;
}

/**
 * What an action is for.
 *
 * Part of every limit is reserved for `prove` (integration, repair, checks,
 * acceptance), so that a run cannot spend everything on building and end with
 * nothing verified.
 */
export type Purpose = 'build' | 'prove';

/** The machine resource an action occupies. `light` actions are not limited. */
export type Slot = 'agent' | 'check' | 'light';

/** Something the policy wants done exactly once. */
export interface Action {
  /** Stable identity. The same key is never completed twice. */
  readonly key: string;
  /** Name of the executor that performs it. */
  readonly kind: string;
  readonly input: unknown;
  readonly slot?: Slot;
  /** Higher starts first; equal priorities keep the policy's order. */
  readonly priority?: number;
  /** Somebody waits for it at a screen: it also starts while the run is paused. */
  readonly urgent?: boolean;
  /** Present when the action calls a model. */
  readonly model?: ModelNeed;
}

export interface ModelNeed {
  readonly role: string;
  readonly purpose: Purpose;
  /**
   * Reserved before the start, so that parallel starts cannot overshoot together,
   * and handed to the executor as its hard cap.
   */
  readonly estimate: Usage;
  /** Model ids this action must not use, e.g. the author's model for a review. */
  readonly avoid?: readonly string[];
}

/** The model an action was started with. */
export interface ModelChoice {
  readonly role: string;
  readonly model: string;
  readonly endpoint: string;
  /**
   * The action asked to avoid this very model (its `avoid` list, e.g. the
   * author's model for a review) and no other was configured, so the wish
   * could not be honoured. A review by this model is self-review, not
   * independent, and the surfaces say so.
   */
  readonly selfReview?: boolean;
}

/**
 * How an effect ended.
 *
 * `failed` is an answer: the policy sees it and reacts. `throttled` and `outage`
 * are weather: the action goes back to "not started", the endpoint cools down,
 * and no attempt is used up. `unusable` means the endpoint cannot serve us at
 * all (bad key, unknown model); waiting will not help, another model might.
 */
export type Outcome =
  | { readonly status: 'ok'; readonly value: unknown }
  | { readonly status: 'failed'; readonly error: string; readonly value?: unknown }
  | { readonly status: 'cancelled'; readonly error?: string }
  | { readonly status: 'throttled'; readonly error: string; readonly retryAt?: number }
  | { readonly status: 'outage'; readonly error: string }
  | { readonly status: 'unusable'; readonly error: string };

/** An outcome the policy gets to see. The others are handled by the engine. */
export type SettledOutcome = Extract<Outcome, { status: 'ok' | 'failed' | 'cancelled' }>;

export function isSettled(outcome: Outcome): outcome is SettledOutcome {
  return outcome.status === 'ok' || outcome.status === 'failed' || outcome.status === 'cancelled';
}

/** Something that ends a rest. Waiting on any of these costs no model call. */
export type Wake =
  | { readonly kind: 'time'; readonly at: number; readonly why: string }
  | { readonly kind: 'probe'; readonly at: number; readonly endpoint: string; readonly why: string }
  | { readonly kind: 'process'; readonly pid: number; readonly why: string }
  | { readonly kind: 'file'; readonly path: string; readonly why: string }
  | {
      /** Fires when the command exits with 0. */
      readonly kind: 'command';
      readonly command: string;
      readonly everyMs: number;
      readonly why: string;
    }
  /** Somebody has to write to the inbox, which ends every rest. */
  | { readonly kind: 'answer'; readonly why: string };

/** How a run ends. Only the policy's acceptance step may ask for `succeeded`. */
export type EndStatus = 'succeeded' | 'partial' | 'blocked' | 'stopped';

export type Control = 'running' | 'paused' | 'stopping';

/** A message from outside the supervisor: a person, the CLI, another tool. */
export interface InboxMessage {
  /** Unique; a message that is delivered twice counts once. */
  readonly id: string;
  /**
   * `steer`: something the user adds or changes. `ask`: a question about the run.
   * `answer`: answers to questions of the run.
   */
  readonly kind: 'pause' | 'resume' | 'stop' | 'limits' | 'steer' | 'ask' | 'answer';
  readonly body?: unknown;
}

export type EngineEventBody =
  | {
      readonly type: 'run.created';
      readonly runId: string;
      readonly limits: Limits;
      /** Whatever the policy needs to start: the request, the contract, the base commit. */
      readonly input: unknown;
    }
  | { readonly type: 'supervisor.started'; readonly pid: number }
  | {
      readonly type: 'effect.intent';
      readonly action: Action;
      /** 1 for the first start; grows when weather or a crash made us start again. */
      readonly run: number;
      readonly model?: ModelChoice;
    }
  | {
      readonly type: 'effect.result';
      readonly key: string;
      readonly outcome: Outcome;
      readonly usage: Usage;
      /** True when a later process found the result of an earlier one. */
      readonly recovered?: boolean;
    }
  | {
      /** A crash swallowed the effect before it had any result. It may start again. */
      readonly type: 'effect.lost';
      readonly key: string;
      readonly usage: Usage;
    }
  | { readonly type: 'endpoint.probed'; readonly endpoint: string; readonly ok: boolean }
  | { readonly type: 'inbox.received'; readonly message: InboxMessage }
  | { readonly type: 'rest.started'; readonly wakes: readonly Wake[] }
  | { readonly type: 'rest.ended'; readonly by: string }
  | { readonly type: 'run.finished'; readonly status: EndStatus; readonly reason: string }
  | { readonly type: 'run.reopened'; readonly reason: string };

export type EngineEvent = EngineEventBody & {
  /** Position in the log, starting at 1, without gaps. */
  readonly seq: number;
  /** Epoch milliseconds. */
  readonly at: number;
};
