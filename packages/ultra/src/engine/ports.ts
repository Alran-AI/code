/** The outside world as the engine sees it. Tests replace every one of these. */

import type {
  EngineEvent,
  EngineEventBody,
  InboxMessage,
  ModelChoice,
  Outcome,
  Usage,
  Wake,
} from './events.js';

export interface Clock {
  now(): number;
}

/**
 * The durable log. There is exactly one writer.
 *
 * `append` returns the event as it was persisted. The engine folds that value
 * and not its own copy, so the live state and a replayed state are built from
 * identical input even when the store masks secrets on the way to disk.
 */
export interface LogStore {
  read(): readonly EngineEvent[];
  append(body: EngineEventBody, at: number): EngineEvent;
}

export interface Waker {
  /** Resolves with the wake that fired, or `undefined` when `signal` ended the wait. */
  wait(wakes: readonly Wake[], signal: AbortSignal): Promise<Wake | undefined>;
}

export interface Inbox {
  /** Messages that are waiting, oldest first. */
  list(): readonly InboxMessage[];
  /** Called after the message is safely in the log. */
  done(id: string): void;
  /** Resolves when a message may have arrived; at once if one is already waiting. */
  changed(signal: AbortSignal): Promise<void>;
}

/** Asks an endpoint whether it is reachable. Must never be a model call. */
export interface EndpointProbe {
  probe(endpoint: string): Promise<boolean>;
}

export interface EffectContext {
  readonly key: string;
  readonly run: number;
  readonly input: unknown;
  readonly model?: ModelChoice;
  /** The most this effect may use. The executor stops it there. */
  readonly cap?: Usage;
  /** Aborted when the policy cancels the action or the run is stopped. */
  readonly signal: AbortSignal;
}

export interface EffectReport {
  readonly outcome: Outcome;
  readonly usage?: Usage;
}

export interface LostEffect {
  readonly lost: true;
  /** What it cost before it vanished. Unknown spend is charged at the reservation. */
  readonly usage?: Usage;
}

/**
 * Performs one kind of action.
 *
 * `recover` is asked when a previous process wrote the intent but no result. It
 * looks at the world and reports what is true: the effect happened (its result),
 * or it did not (`lost`). An executor without `recover` declares that doing the
 * action twice is harmless.
 */
export interface Executor {
  start(context: EffectContext): Promise<EffectReport>;
  recover?(context: EffectContext): Promise<EffectReport | LostEffect>;
}

/** A place where one agent or one check works, apart from everything else. */
export interface Workspace {
  readonly id: string;
  readonly dir: string;
  /** The commit it was created from. */
  readonly base: string;
  /** Places outside of `dir` that its tools need to read, such as its history. */
  readonly needs?: readonly string[];
  /** Files among or near them that nobody working here may read. */
  readonly secrets?: readonly string[];
  /** Installed dependencies of the project. They can be used and even written, but no change lasts. */
  readonly lent?: readonly Loan[];
}

export interface Loan {
  readonly from: string;
  /** Where it appears inside of the workspace. */
  readonly to: string;
}

export interface CommandSpec {
  /** Identity of this execution; a second supervisor finds it again by this name. */
  readonly name: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface CommandResult {
  /** `null` when it did not end by itself: timeout, cancel or a foreign signal. */
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly durationMs: number;
}

export interface Snapshot {
  readonly commit: string;
  /** Paths that differ from the workspace's base, both sides of a rename. */
  readonly files: readonly string[];
}

/**
 * Where work happens. Git worktrees implement this today; a cloud computer that
 * can be frozen and forked while running can implement it later.
 */
export interface Workspaces {
  /** Creates a fresh workspace, replacing one with the same id. */
  create(input: { readonly id: string; readonly ref: string }): Promise<Workspace>;
  /** The workspace an earlier supervisor created. `undefined`: gone or incomplete. */
  open(id: string): Promise<Workspace | undefined>;
  run(workspace: Workspace, command: CommandSpec): Promise<CommandResult>;
  /** Finds a command an earlier supervisor started. `undefined`: it left no result. */
  reattach(command: CommandSpec): Promise<CommandResult | undefined>;
  /** Freezes the current content without touching it. Ignored files are not part of it. */
  snapshot(workspace: Workspace, message: string): Promise<Snapshot>;
  fork(workspace: Workspace, id: string): Promise<Workspace>;
  destroy(id: string): Promise<void>;
}
