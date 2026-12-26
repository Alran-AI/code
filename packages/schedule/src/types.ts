/** What a schedule is, what happened to it, and what clients send. JSON all the way. */

/** What runs. An Ultra goal, or one headless prompt (`alran exec`). */
export type TaskKind = 'ultra' | 'prompt';

/** `smart` asks the approval model and refuses what needs a person; `full` allows everything. */
export type Permission = 'smart' | 'full';

/** What happens to a due time that passed while nothing was running to start it. */
export type Missed = 'skip' | 'run-once';

export type When =
  | { readonly kind: 'once'; readonly at: number }
  | { readonly kind: 'interval'; readonly everyMs: number; readonly anchor: number }
  | { readonly kind: 'cron'; readonly expression: string };

/** The part of a schedule a run needs. A run keeps its own copy, so later edits do not change it. */
export interface Task {
  readonly name: string;
  readonly cwd: string;
  readonly kind: TaskKind;
  /** The goal of an Ultra run, or the prompt. */
  readonly text: string;
  /** Ultra: `<provider>/<model>` of the workers. Prompt: the model of the turn. */
  readonly model?: string;
  /** Ultra only: the most a run may cost, in dollars. */
  readonly budgetUsd?: number;
  /** Ultra: the deadline of a run. Prompt: the timeout of the turn. */
  readonly timeLimitMs?: number;
  /** Prompts only. Ultra workers are isolated by Ultra itself. */
  readonly permission: Permission;
  /** Ultra only: find out what has to be true, build nothing. */
  readonly planOnly?: boolean;
  /** Ultra only: let workers and checks use the network. */
  readonly network?: boolean;
}

export interface Schedule extends Task {
  readonly id: string;
  readonly when: When;
  /** IANA name; cron expressions and dates without an offset are read in it. */
  readonly timezone: string;
  readonly missed: Missed;
  /** A new run may start while an earlier one of this schedule still works. */
  readonly overlap: boolean;
  /** Failures in a row after which the schedule pauses itself. */
  readonly maxFailures: number;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The next due time; `null` when there is none (paused, or a one-time schedule that is over). */
  readonly nextAt: number | null;
  /** Failed runs in a row. */
  readonly failures: number;
  /** Why the schedule paused itself. */
  readonly pausedReason?: string;
}

export type RunStatus =
  /** Claimed, waiting for a free slot. Nothing was started. */
  | 'queued'
  /** A process of its own is being started for it. */
  | 'starting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  /** Due, but deliberately not started. */
  | 'skipped';

export const ACTIVE: ReadonlySet<RunStatus> = new Set(['queued', 'starting', 'running']);

/** A process, told apart from a later one with the same pid. */
export interface ProcessRef {
  readonly pid: number;
  readonly identity: string;
}

export interface RunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly task: Task;
  readonly trigger: 'due' | 'manual' | 'missed';
  /** The due time it was claimed for. */
  readonly dueAt: number;
  readonly createdAt: number;
  readonly status: RunStatus;
  /** When the process for it was last started. */
  readonly spawnedAt?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  /** The process that sees the run through. */
  readonly owner?: ProcessRef;
  /** The `alran exec` process of a prompt, the leader of its own process group. */
  readonly child?: ProcessRef;
  /** How often a lost watcher of an Ultra run was replaced. */
  readonly rewatched?: number;
  readonly cancelRequested?: boolean;
  /** Why it failed or was skipped. */
  readonly error?: string;
  readonly costUsd?: number;
  readonly tokens?: number;
  /** Where the result is. */
  readonly ultraRunId?: string;
  readonly sessionId?: string;
  readonly branch?: string;
}

export interface Settings {
  /** Scheduled runs that may work at the same time. */
  readonly maxParallel: number;
}

/**
 * What a client sends to create a schedule. An edit sends a part of it; `null`
 * takes an optional value away. Exactly one of `at`, `every` and `cron` says when.
 */
export interface ScheduleInput {
  name?: string;
  cwd?: string;
  kind?: TaskKind;
  text?: string;
  model?: string | null;
  budgetUsd?: number | string | null;
  /** `90s`, `30m`, `2h` or `1d`. */
  timeLimit?: string | null;
  permission?: Permission;
  planOnly?: boolean;
  network?: boolean;
  /** `2026-12-27 09:00` in the time zone, a time with an offset, or `+2h`. */
  at?: string;
  every?: string;
  cron?: string;
  timezone?: string;
  missed?: Missed;
  overlap?: boolean;
  maxFailures?: number;
  enabled?: boolean;
}

export interface DaemonStatus {
  readonly running: boolean;
  readonly pid?: number;
  readonly since?: number;
  readonly lastTickAt?: number;
  readonly version?: string;
}

/** A schedule as clients show it. */
export interface ScheduleView extends Schedule {
  /** "every 30m", "cron 0 3 * * *", "once on ...". */
  readonly whenText: string;
  readonly lastRun?: RunRecord;
  readonly activeRuns: number;
}

export interface Overview {
  readonly schedules: readonly ScheduleView[];
  readonly settings: Settings;
  readonly daemon: DaemonStatus;
}
