/**
 * The files under `<data dir>/schedule`. Several processes use them at once
 * (the scheduler, runners, the CLI, the web server), so every change happens
 * under one lock and every file is replaced whole.
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

import { acquireLease, writeAtomic } from '@alran/ultra/node';

import { ScheduleError } from './errors.js';
import type { RunRecord, Schedule, Settings } from './types.js';

export interface State {
  version: 1;
  settings: Settings;
  schedules: Schedule[];
  /** Runs that are not over, so that finding them does not mean reading every record. */
  active: string[];
}

export const DEFAULT_SETTINGS: Settings = { maxParallel: 2 };

export const SCHEDULE_ID = /^s[0-9a-f]{8}$/u;
export const RUN_ID = /^s[0-9a-f]{8}-[0-9a-z]{6,24}$/u;

const LOCK_WAIT_MS = 15_000;

/**
 * The shell of an agent is started without `ALRAN_DATA_DIR`. The program that
 * runs the agent names its data directory here, so that `alran schedule` in that
 * shell means the same schedules as the client the user is using.
 */
export const SCHEDULE_DATA_DIR_ENV = 'ALRAN_SCHEDULE_DATA_DIR';

export const scheduleDirectory = (dataDir: string): string => path.join(dataDir, 'schedule');

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export class Store {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = scheduleDirectory(dataDir);
  }

  private get file(): string {
    return path.join(this.root, 'schedules.json');
  }

  prepare(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  read(): State {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, settings: DEFAULT_SETTINGS, schedules: [], active: [] };
      }
      throw error;
    }
    try {
      const state = JSON.parse(text) as State;
      if (state.version !== 1 || !Array.isArray(state.schedules) || !Array.isArray(state.active)) throw new Error('shape');
      return { ...state, settings: { ...DEFAULT_SETTINGS, ...state.settings } };
    } catch {
      // Starting over would silently drop schedules, or start runs twice.
      throw new ScheduleError(`${this.file} is damaged or from a newer version. Nothing was changed.`, 'conflict');
    }
  }

  /** Runs `edit` alone. What it changes in the state is written when it returns. */
  change<T>(edit: (state: State) => T): T {
    this.prepare();
    const lease = path.join(this.root, 'store.lease');
    let release = acquireLease(lease);
    for (const until = Date.now() + LOCK_WAIT_MS; !release; release = acquireLease(lease)) {
      if (Date.now() > until) throw new ScheduleError('The schedules are locked by another process. Try again.', 'conflict');
      sleep(15);
    }
    try {
      const state = this.read();
      const before = JSON.stringify(state);
      const result = edit(state);
      const after = JSON.stringify(state);
      if (after !== before) {
        writeAtomic(this.file, after);
        chmodSync(this.file, 0o600);
      }
      return result;
    } finally {
      release();
    }
  }

  private runFile(runId: string, extension: 'json' | 'log'): string {
    if (!RUN_ID.test(runId)) throw new ScheduleError(`There is no run "${runId}".`, 'not-found');
    return path.join(this.root, 'runs', runId.slice(0, 9), `${runId}.${extension}`);
  }

  readRun(runId: string): RunRecord | undefined {
    try {
      return JSON.parse(readFileSync(this.runFile(runId, 'json'), 'utf8')) as RunRecord;
    } catch {
      return undefined;
    }
  }

  /** Call inside `change`. */
  writeRun(record: RunRecord): void {
    const file = this.runFile(record.id, 'json');
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeAtomic(file, JSON.stringify(record));
    chmodSync(file, 0o600);
  }

  /** Newest first. Ids start with their schedule and go on with the time. */
  runIds(scheduleId: string): string[] {
    if (!SCHEDULE_ID.test(scheduleId)) return [];
    try {
      return readdirSync(path.join(this.root, 'runs', scheduleId))
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -5))
        .filter((name) => RUN_ID.test(name))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  removeRun(runId: string): void {
    rmSync(this.runFile(runId, 'json'), { force: true });
    rmSync(this.runFile(runId, 'log'), { force: true });
  }

  removeRuns(scheduleId: string): void {
    if (SCHEDULE_ID.test(scheduleId)) rmSync(path.join(this.root, 'runs', scheduleId), { recursive: true, force: true });
  }

  logFile(runId: string): string {
    return this.runFile(runId, 'log');
  }

  appendLog(runId: string, text: string): void {
    try {
      appendFileSync(this.logFile(runId), text, { mode: 0o600 });
    } catch {
      // The schedule was deleted meanwhile.
    }
  }

  /** The end of a log, at most `bytes` long. */
  readLog(runId: string, bytes = 64 * 1024): string {
    return tail(this.logFile(runId), bytes);
  }
}

export function tail(file: string, bytes: number): string {
  let handle: number | undefined;
  try {
    const size = statSync(file).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    handle = openSync(file, 'r');
    readSync(handle, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}
