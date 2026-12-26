/**
 * Everything that can be done with schedules. Every client and the scheduler
 * use this; nothing here touches a project folder while a timer waits for it.
 */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { daemonStatus, ensureDaemon } from './daemon.js';
import { ScheduleError } from './errors.js';
import { define, type Definition } from './input.js';
import { alive, signalGroup } from './processes.js';
import { RUN_ID, Store, type State } from './store.js';
import { describeWhen, nextDue } from './time.js';
import {
  ACTIVE,
  type Overview,
  type RunRecord,
  type RunStatus,
  type Schedule,
  type ScheduleInput,
  type ScheduleView,
  type Settings,
  type Task,
} from './types.js';

/** Later than this, a due time counts as missed. */
export const MISSED_AFTER_MS = 5 * 60_000;
/** A process that was started has this long to say so. */
export const START_PATIENCE_MS = 2 * 60_000;
export const HISTORY_PER_SCHEDULE = 100;
export const MAX_SCHEDULES = 500;
const MAX_REWATCHES = 5;
const FOLDER_PATIENCE_MS = 5_000;

export interface ServiceOptions {
  readonly dataDir: string;
  /** How to start `alran`, for example `['node', '/usr/lib/alran/cli.js']`. */
  readonly alran: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Starts the process that sees one run through. */
  readonly spawnRunner?: (runId: string) => void | Promise<void>;
  /** Start the background scheduler when schedules need it. On by default. */
  readonly autoStart?: boolean;
  /** What the scheduler does, for its log. */
  readonly log?: (line: string) => void;
}

/** What a host may set; it knows its data directory and how to start itself. */
export type ScheduleServiceHost = Partial<ServiceOptions>;

/** What became of a run. */
export interface Outcome {
  readonly status: Exclude<RunStatus, 'queued' | 'starting' | 'running'>;
  readonly error?: string;
  readonly costUsd?: number;
  readonly tokens?: number;
  readonly sessionId?: string;
  readonly ultraRunId?: string;
  readonly branch?: string;
}

/** A folder on a network mount may answer late, or never. */
export async function checkFolder(folder: string, patience = FOLDER_PATIENCE_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const info = await Promise.race([
    stat(folder).catch(() => undefined),
    new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), patience);
    }),
  ]);
  clearTimeout(timer);
  if (info === 'late') throw new ScheduleError(`The folder ${folder} is not answering.`);
  if (!info?.isDirectory()) throw new ScheduleError(`There is no folder ${folder}.`);
}

const taskOf = (schedule: Definition): Task => ({
  name: schedule.name,
  cwd: schedule.cwd,
  kind: schedule.kind,
  text: schedule.text,
  ...(schedule.model ? { model: schedule.model } : {}),
  ...(schedule.budgetUsd !== undefined ? { budgetUsd: schedule.budgetUsd } : {}),
  ...(schedule.timeLimitMs !== undefined ? { timeLimitMs: schedule.timeLimitMs } : {}),
  permission: schedule.permission,
  ...(schedule.planOnly ? { planOnly: true } : {}),
  ...(schedule.network ? { network: true } : {}),
});

export class ScheduleService {
  readonly store: Store;
  readonly dataDir: string;
  readonly alran: readonly string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(private readonly options: ServiceOptions) {
    this.dataDir = options.dataDir;
    this.alran = options.alran;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.store = new Store(options.dataDir);
  }

  /* ---------------------------------------------------------------- reading -- */

  private find(state: State, ref: string): Schedule {
    const wanted = ref.trim();
    const exact = state.schedules.find((entry) => entry.id === wanted);
    if (exact) return exact;
    const named = state.schedules.filter((entry) => entry.name.toLowerCase() === wanted.toLowerCase());
    const near = named.length ? named : state.schedules.filter((entry) => wanted.length >= 3 && entry.id.startsWith(wanted));
    if (near.length === 1) return near[0]!;
    throw new ScheduleError(
      near.length > 1
        ? `Several schedules match "${ref}": ${near.map((entry) => entry.id).join(', ')}. Use the id.`
        : `There is no schedule "${ref}".`,
      'not-found',
    );
  }

  private view(state: State, schedule: Schedule): ScheduleView {
    const [latest] = this.store.runIds(schedule.id);
    const lastRun = latest ? this.store.readRun(latest) : undefined;
    return {
      ...schedule,
      whenText: describeWhen(schedule.when, schedule.timezone),
      ...(lastRun ? { lastRun } : {}),
      activeRuns: state.active.filter((id) => id.startsWith(schedule.id)).length,
    };
  }

  list(): ScheduleView[] {
    const state = this.store.read();
    return state.schedules
      .map((schedule) => this.view(state, schedule))
      .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || a.name.localeCompare(b.name));
  }

  get(ref: string): ScheduleView {
    const state = this.store.read();
    return this.view(state, this.find(state, ref));
  }

  overview(): Overview {
    return { schedules: this.list(), settings: this.settings(), daemon: daemonStatus(this.dataDir) };
  }

  settings(): Settings {
    return this.store.read().settings;
  }

  configure(patch: { maxParallel?: unknown }): Settings {
    const { maxParallel } = patch;
    if (maxParallel !== undefined && !(Number.isInteger(maxParallel) && (maxParallel as number) >= 1 && (maxParallel as number) <= 16)) {
      throw new ScheduleError('The number of parallel runs is between 1 and 16.');
    }
    return this.store.change((state) => {
      if (maxParallel !== undefined) state.settings = { ...state.settings, maxParallel: maxParallel as number };
      return state.settings;
    });
  }

  /** Run history, newest first: of one schedule, or of all. */
  runs(ref?: string, limit = 20): RunRecord[] {
    const state = this.store.read();
    const ids = ref
      ? this.store.runIds(this.find(state, ref).id)
      : state.schedules.flatMap((schedule) => this.store.runIds(schedule.id).slice(0, limit));
    return ids
      .map((id) => this.store.readRun(id))
      .filter((run): run is RunRecord => run !== undefined)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, limit);
  }

  run(runId: string): RunRecord {
    const found = RUN_ID.test(runId) ? this.store.readRun(runId) : undefined;
    if (!found) throw new ScheduleError(`There is no run "${runId}".`, 'not-found');
    return found;
  }

  log(runId: string, bytes?: number): string {
    this.run(runId);
    return this.store.readLog(runId, bytes);
  }

  /* --------------------------------------------------------------- changing -- */

  async create(input: ScheduleInput): Promise<ScheduleView> {
    const now = this.now();
    const definition = define(input, now);
    await checkFolder(definition.cwd);
    const view = this.store.change((state) => {
      if (state.schedules.length >= MAX_SCHEDULES) throw new ScheduleError(`There can be at most ${MAX_SCHEDULES} schedules.`);
      let id: string;
      do id = `s${randomBytes(4).toString('hex')}`;
      while (state.schedules.some((entry) => entry.id === id));
      const schedule: Schedule = {
        ...definition,
        id,
        createdAt: now,
        updatedAt: now,
        nextAt: definition.enabled ? nextDue(definition.when, definition.timezone, now) : null,
        failures: 0,
      };
      state.schedules.push(schedule);
      return this.view(state, schedule);
    });
    if (view.enabled) await this.wake();
    return view;
  }

  async update(ref: string, patch: ScheduleInput): Promise<ScheduleView> {
    const current = this.get(ref);
    const moved = typeof patch.cwd === 'string' && path.resolve(patch.cwd) !== current.cwd;
    if (moved) await checkFolder(patch.cwd!);
    const view = this.store.change((state) => {
      const before = this.find(state, current.id);
      const now = this.now();
      const definition = define(patch, now, before);
      const timing =
        JSON.stringify(definition.when) !== JSON.stringify(before.when) ||
        definition.timezone !== before.timezone ||
        definition.enabled !== before.enabled;
      const nextAt = !definition.enabled
        ? null
        : timing
          ? nextDue(definition.when, definition.timezone, now)
          : before.nextAt;
      const asked = patch.enabled === true && Object.keys(patch).length === 1;
      if ((timing || asked) && definition.enabled && nextAt === null) {
        throw new ScheduleError('Its time has passed. Choose a new time.');
      }
      const reenabled = definition.enabled && !before.enabled;
      const next: Schedule = {
        ...definition,
        id: before.id,
        createdAt: before.createdAt,
        updatedAt: now,
        nextAt,
        failures: reenabled ? 0 : before.failures,
        ...(!definition.enabled && before.pausedReason ? { pausedReason: before.pausedReason } : {}),
      };
      state.schedules = state.schedules.map((entry) => (entry.id === next.id ? next : entry));
      if (!next.enabled) this.dropQueued(state, next.id, 'The schedule was paused.');
      return this.view(state, next);
    });
    if (view.enabled) await this.wake();
    return view;
  }

  async setEnabled(ref: string, enabled: boolean): Promise<ScheduleView> {
    return this.update(ref, { enabled });
  }

  remove(ref: string, options: { force?: boolean } = {}): Schedule {
    return this.store.change((state) => {
      const schedule = this.find(state, ref);
      const working = state.active
        .filter((id) => id.startsWith(schedule.id))
        .filter((id) => this.store.readRun(id)?.status !== 'queued');
      if (working.length && !options.force) {
        throw new ScheduleError('A run of this schedule is still going. Cancel it first, or delete with force.', 'conflict');
      }
      // The processes of these runs find their record gone and stop their work.
      state.active = state.active.filter((id) => !id.startsWith(schedule.id));
      state.schedules = state.schedules.filter((entry) => entry.id !== schedule.id);
      this.store.removeRuns(schedule.id);
      return schedule;
    });
  }

  async runNow(ref: string): Promise<RunRecord> {
    const record = this.store.change((state) => {
      const schedule = this.find(state, ref);
      if (!schedule.overlap && state.active.some((id) => id.startsWith(schedule.id))) {
        throw new ScheduleError('A run of this schedule is queued or going already.', 'conflict');
      }
      const now = this.now();
      return this.record(state, schedule, { trigger: 'manual', dueAt: now, status: 'queued' });
    });
    await this.dispatch();
    await this.wake();
    return this.run(record.id);
  }

  async cancel(runId: string): Promise<RunRecord> {
    this.run(runId);
    this.store.change((state) => {
      const record = this.store.readRun(runId);
      if (!record || !ACTIVE.has(record.status)) throw new ScheduleError('This run is over already.', 'conflict');
      if (record.status === 'queued') this.close(state, record, { status: 'cancelled' });
      else this.store.writeRun({ ...record, cancelRequested: true });
    });
    return this.run(runId);
  }

  /* -------------------------------------------------------------- the runs -- */

  private record(
    state: State,
    schedule: Schedule,
    facts: Pick<RunRecord, 'trigger' | 'dueAt' | 'status'> & Partial<RunRecord>,
  ): RunRecord {
    const now = this.now();
    const record: RunRecord = {
      ...facts,
      id: `${schedule.id}-${now.toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`,
      scheduleId: schedule.id,
      task: taskOf(schedule),
      createdAt: now,
      ...(ACTIVE.has(facts.status) ? {} : { endedAt: now }),
    };
    this.store.writeRun(record);
    this.options.log?.(`run ${record.id} of "${schedule.name}": ${record.status}${record.error ? ` (${record.error})` : ''}`);
    if (ACTIVE.has(record.status)) state.active.push(record.id);
    for (const old of this.store.runIds(schedule.id).slice(HISTORY_PER_SCHEDULE)) {
      if (!state.active.includes(old)) this.store.removeRun(old);
    }
    return record;
  }

  private dropQueued(state: State, scheduleId: string, why: string): void {
    for (const id of state.active.filter((entry) => entry.startsWith(scheduleId))) {
      const record = this.store.readRun(id);
      if (record?.status === 'queued' && record.trigger !== 'manual') {
        this.close(state, record, { status: 'skipped', error: why });
      }
    }
  }

  /** Ends a run and counts it for its schedule. Call inside `change`. */
  private close(state: State, record: RunRecord, outcome: Outcome): void {
    const ended: RunRecord = { ...record, ...outcome, endedAt: this.now() };
    this.store.writeRun(ended);
    state.active = state.active.filter((id) => id !== record.id);
    const schedule = state.schedules.find((entry) => entry.id === record.scheduleId);
    if (!schedule) return;
    const bad = outcome.status === 'failed' || outcome.status === 'timeout';
    if (!bad && outcome.status !== 'succeeded') return;
    const failures = bad ? schedule.failures + 1 : 0;
    const stop = bad && schedule.enabled && failures >= schedule.maxFailures;
    state.schedules = state.schedules.map((entry) =>
      entry.id === schedule.id
        ? {
            ...entry,
            failures,
            ...(stop
              ? {
                  enabled: false,
                  nextAt: null,
                  pausedReason: `Paused after ${failures} failed ${failures === 1 ? 'run' : 'runs'} in a row. Last: ${outcome.error ?? outcome.status}`.slice(0, 500),
                }
              : {}),
          }
        : entry,
    );
    if (stop) this.dropQueued(state, schedule.id, 'The schedule paused itself after repeated failures.');
  }

  /** The process of a run claims it. Nothing is returned when it must not work. */
  takeOver(runId: string, owner: NonNullable<RunRecord['owner']>): RunRecord | undefined {
    return this.store.change((state) => {
      const record = this.store.readRun(runId);
      if (!record || !state.active.includes(runId) || record.owner) return undefined;
      if (record.status !== 'starting' && !(record.status === 'running' && record.ultraRunId)) return undefined;
      if (record.cancelRequested && !record.ultraRunId) {
        this.close(state, record, { status: 'cancelled' });
        return undefined;
      }
      const taken: RunRecord = { ...record, owner, status: 'running', startedAt: record.startedAt ?? this.now() };
      this.store.writeRun(taken);
      return taken;
    });
  }

  /** What the process of a run learns while it works. */
  note(runId: string, facts: Partial<Pick<RunRecord, 'child' | 'ultraRunId' | 'sessionId' | 'costUsd' | 'tokens' | 'branch'>>): void {
    this.store.change(() => {
      const record = this.store.readRun(runId);
      if (record && ACTIVE.has(record.status)) this.store.writeRun({ ...record, ...facts });
    });
  }

  finish(runId: string, outcome: Outcome): void {
    this.store.change((state) => {
      const record = this.store.readRun(runId);
      if (record && ACTIVE.has(record.status)) this.close(state, record, outcome);
    });
  }

  /** Whether the work of a run should stop: cancelled, or its schedule is gone. */
  cancelled(runId: string): boolean {
    const record = this.store.readRun(runId);
    return !record || record.cancelRequested === true || record.status === 'cancelled';
  }

  /* --------------------------------------------------------- the scheduler -- */

  /** One look at the clock: lost runs are settled, due times claimed, waiting runs started. */
  async tick(): Promise<void> {
    const again = this.settle();
    this.claimDue();
    for (const runId of again) await this.launch(runId);
    await this.dispatch();
  }

  /**
   * Claims every due time once. The next due time is stored in the same step as
   * the run, so no other process, and no restart, can claim it again.
   */
  claimDue(): void {
    const now = this.now();
    // Without the lock first: nothing is due most of the time.
    if (!this.store.read().schedules.some((s) => s.enabled && s.nextAt !== null && s.nextAt <= now)) return;
    this.store.change((state) => {
      for (const schedule of [...state.schedules]) {
        if (!schedule.enabled || schedule.nextAt === null || schedule.nextAt > now) continue;
        const dueAt = schedule.nextAt;
        const late = now - dueAt > MISSED_AFTER_MS;
        const next = nextDue(schedule.when, schedule.timezone, now);
        state.schedules = state.schedules.map((entry) => (entry.id === schedule.id ? { ...entry, nextAt: next } : entry));
        if (late && schedule.missed === 'skip') {
          this.record(state, schedule, {
            trigger: 'missed',
            dueAt,
            status: 'skipped',
            error: 'Missed while the scheduler was not running.',
          });
        } else if (!schedule.overlap && state.active.some((id) => id.startsWith(schedule.id))) {
          this.record(state, schedule, {
            trigger: 'due',
            dueAt,
            status: 'skipped',
            error: 'The run before it was still going.',
          });
        } else {
          this.record(state, schedule, { trigger: late ? 'missed' : 'due', dueAt, status: 'queued' });
        }
      }
    });
  }

  /** Runs whose process is gone. Returns the ones that need a new watcher. */
  private settle(): string[] {
    if (this.store.read().active.length === 0) return [];
    return this.store.change((state) => {
      const again: string[] = [];
      for (const id of [...state.active]) {
        const record = this.store.readRun(id);
        if (!record || !ACTIVE.has(record.status)) {
          state.active = state.active.filter((entry) => entry !== id);
          continue;
        }
        if (record.status === 'queued') continue;
        const lost = record.owner
          ? !alive(record.owner)
          : this.now() - (record.spawnedAt ?? record.createdAt) > START_PATIENCE_MS;
        if (!lost) continue;
        // An Ultra run lives in a process of its own: watching it again starts nothing.
        if (record.ultraRunId && (record.rewatched ?? 0) < MAX_REWATCHES) {
          const { owner: _, ...rest } = record;
          this.store.writeRun({ ...rest, spawnedAt: this.now(), rewatched: (record.rewatched ?? 0) + 1 });
          again.push(id);
          continue;
        }
        this.options.log?.(`run ${id}: its process is gone`);
        if (record.child) signalGroup(record.child, 'SIGKILL');
        this.close(state, record, {
          status: 'failed',
          error: record.owner
            ? 'The process that ran it ended without a result (a crash or a restart). It was not started again.'
            : 'The process for this run did not start. It was not tried again.',
        });
      }
      return again;
    });
  }

  /** Starts waiting runs while there is room. */
  async dispatch(): Promise<void> {
    if (this.store.read().active.length === 0) return;
    const ready = this.store.change((state) => {
      const records = state.active
        .map((id) => this.store.readRun(id))
        .filter((record): record is RunRecord => record !== undefined)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const busy = records.filter((record) => record.status !== 'queued');
      const chosen: string[] = [];
      for (const record of records) {
        if (busy.length >= state.settings.maxParallel) break;
        if (record.status !== 'queued') continue;
        const schedule = state.schedules.find((entry) => entry.id === record.scheduleId);
        if (!schedule?.overlap && busy.some((other) => other.scheduleId === record.scheduleId)) continue;
        const starting: RunRecord = { ...record, status: 'starting', spawnedAt: this.now() };
        this.store.writeRun(starting);
        busy.push(starting);
        chosen.push(record.id);
      }
      return chosen;
    });
    for (const runId of ready) {
      this.options.log?.(`starting run ${runId}`);
      await this.launch(runId);
    }
  }

  private async launch(runId: string): Promise<void> {
    try {
      await (this.options.spawnRunner ?? ((id) => this.spawnRunner(id)))(runId);
    } catch (error) {
      this.finish(runId, { status: 'failed', error: `It could not be started: ${(error as Error).message}` });
    }
  }

  /**
   * The process of a run depends on nobody: not on this one, not on a terminal.
   * It starts in the data directory, so a project that does not answer only
   * holds up its own run.
   */
  private async spawnRunner(runId: string): Promise<void> {
    mkdirSync(this.store.root, { recursive: true });
    const log = openSync(this.store.logFile(runId), 'a', 0o600);
    try {
      const [program = 'alran', ...first] = this.alran;
      const child = spawn(program, [...first, 'schedule', 'run-one', runId], {
        cwd: this.store.root,
        env: { ...this.env, ALRAN_DATA_DIR: this.dataDir },
        detached: true,
        stdio: ['ignore', log, log],
      });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
    } finally {
      closeSync(log);
    }
  }

  /**
   * Makes sure that somebody watches the clock. What was asked for has been saved
   * by now, so trouble here is not an error of the request: clients show whether
   * the scheduler runs.
   */
  private async wake(): Promise<void> {
    if (this.options.autoStart === false) return;
    await ensureDaemon({ dataDir: this.dataDir, alran: this.alran, env: this.env }).catch((error: Error) =>
      this.options.log?.(error.message),
    );
  }
}
