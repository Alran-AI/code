/**
 * The background scheduler: one per data directory, so one per user. A lease
 * file says which process it is; closing a terminal or a browser stops nothing.
 * It only reads and writes the data directory and starts runners.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { acquireLease, holderOf, readJson, writeAtomic } from '@alran/ultra/node';

import { ScheduleError } from './errors.js';
import { alive, self } from './processes.js';
import { scheduleDirectory, tail } from './store.js';
import type { DaemonStatus } from './types.js';

export const TICK_MS = 5_000;
const START_PATIENCE_MS = 30_000;
const STOP_PATIENCE_MS = 10_000;
const UNIT = 'alran-scheduler.service';

export const daemonPidFile = (dataDir: string): string => path.join(scheduleDirectory(dataDir), 'scheduler.pid');
export const daemonLogFile = (dataDir: string): string => path.join(scheduleDirectory(dataDir), 'scheduler.log');
const stateFile = (dataDir: string): string => path.join(scheduleDirectory(dataDir), 'scheduler.json');

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export function daemonStatus(dataDir: string): DaemonStatus {
  const lease = holderOf(daemonPidFile(dataDir));
  if (!lease) return { running: false };
  const state = readJson(stateFile(dataDir)) as { pid?: number; lastTickAt?: number; version?: string } | undefined;
  return {
    running: true,
    pid: lease.pid,
    since: lease.since,
    ...(state?.pid === lease.pid && state.lastTickAt ? { lastTickAt: state.lastTickAt } : {}),
    ...(state?.pid === lease.pid && state.version ? { version: state.version } : {}),
  };
}

export function daemonLog(dataDir: string, lines = 100): string {
  const text = tail(daemonLogFile(dataDir), 256 * 1024).trimEnd();
  return text ? text.split('\n').slice(-Math.max(1, lines)).join('\n') : 'No log yet.';
}

/** Runs the scheduler in this process until it is told to end. */
export async function runDaemon(input: {
  dataDir: string;
  tick: () => Promise<void>;
  version: string;
  write: (line: string) => void;
  signal?: AbortSignal;
  tickMs?: number;
}): Promise<void> {
  const { dataDir, write } = input;
  mkdirSync(scheduleDirectory(dataDir), { recursive: true, mode: 0o700 });
  const release = acquireLease(daemonPidFile(dataDir));
  if (!release) {
    const other = holderOf(daemonPidFile(dataDir));
    throw new ScheduleError(`The scheduler is running already${other ? ` (process ${other.pid})` : ''}.`, 'conflict');
  }
  let ended = false;
  let wake = (): void => undefined;
  const end = (): void => {
    ended = true;
    wake();
  };
  process.once('SIGINT', end);
  process.once('SIGTERM', end);
  input.signal?.addEventListener('abort', end, { once: true });
  const stamp = (line: string): void => write(`${new Date().toISOString()} ${line}`);
  let complaint = '';
  try {
    stamp(`scheduler ${input.version} started (process ${process.pid})`);
    // A tick is followed one period later, measured from when it started, so a slow
    // tick, a busy machine or a laptop that was asleep stretches that one gap instead
    // of pushing every later tick back (the docs promise the clock is looked at every
    // period, not every period plus the work of the last one). A tick that took longer
    // than the period is followed one period after it ends, so a long tick does not
    // turn the loop into a busy wait.
    const period = input.tickMs ?? TICK_MS;
    while (!ended && !input.signal?.aborted) {
      const started = Date.now();
      try {
        await input.tick();
        complaint = '';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The same trouble every few seconds would fill the disk.
        if (message !== complaint) stamp(`error: ${message}`);
        complaint = message;
      }
      writeAtomic(stateFile(dataDir), JSON.stringify({ pid: process.pid, lastTickAt: Date.now(), version: input.version }));
      if (ended) break;
      await new Promise<void>((done) => {
        const timer = setTimeout(done, Math.max(period, started + period - Date.now()));
        wake = () => {
          clearTimeout(timer);
          done();
        };
      });
    }
    stamp('scheduler stopped; runs that are under way go on');
  } finally {
    process.off('SIGINT', end);
    process.off('SIGTERM', end);
    rmSync(stateFile(dataDir), { force: true });
    release();
  }
}

export interface DaemonHost {
  readonly dataDir: string;
  readonly alran: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

/** Starts the scheduler in the background, unless it runs. Returns when it does. */
export async function ensureDaemon({ dataDir, alran, env = process.env }: DaemonHost): Promise<{ already: boolean; status: DaemonStatus }> {
  const current = daemonStatus(dataDir);
  if (current.running) return { already: true, status: current };
  mkdirSync(scheduleDirectory(dataDir), { recursive: true, mode: 0o700 });
  const file = daemonLogFile(dataDir);
  try {
    if (statSync(file).size > 5 * 1024 * 1024) renameSync(file, `${file}.1`);
  } catch {
    // No log yet.
  }
  const out = openSync(file, 'a', 0o600);
  let ended = false;
  try {
    const [program = 'alran', ...first] = alran;
    const child = spawn(program, [...first, 'schedule', 'daemon', 'run'], {
      cwd: scheduleDirectory(dataDir),
      env: { ...env, ALRAN_DATA_DIR: dataDir },
      detached: true,
      stdio: ['ignore', out, out],
    });
    child.on('exit', () => (ended = true));
    child.on('error', () => (ended = true));
    child.unref();
  } finally {
    closeSync(out);
  }
  for (const until = Date.now() + START_PATIENCE_MS; Date.now() < until; await sleep(100)) {
    const status = daemonStatus(dataDir);
    // Another caller's scheduler counts as much as this one.
    if (status.running) return { already: false, status };
    if (ended) break;
  }
  throw new ScheduleError(`The scheduler did not start.\n${daemonLog(dataDir, 15)}`, 'conflict');
}

export async function stopDaemon(dataDir: string): Promise<number | undefined> {
  const lease = holderOf(daemonPidFile(dataDir));
  if (!lease) return undefined;
  const ref = { pid: lease.pid, identity: lease.identity };
  if (lease.pid === self().pid) throw new ScheduleError('The scheduler cannot stop itself this way.', 'conflict');
  process.kill(lease.pid, 'SIGTERM');
  for (const until = Date.now() + STOP_PATIENCE_MS; Date.now() < until && alive(ref); ) await sleep(100);
  if (alive(ref)) process.kill(lease.pid, 'SIGKILL');
  rmSync(daemonPidFile(dataDir), { force: true });
  rmSync(stateFile(dataDir), { force: true });
  return lease.pid;
}

/* -------------------------------------------------------------- autostart -- */

const quoted = (value: string): string =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;

export function unitFile(input: { alran: readonly string[]; dataDir: string; path: string }): string {
  const command = [...input.alran, 'schedule', 'daemon', 'run'].map((part) => quoted(part).replaceAll('$', '$$$$'));
  return `[Unit]
Description=Alran scheduler

[Service]
ExecStart=${command.join(' ')}
Environment=${quoted(`ALRAN_DATA_DIR=${input.dataDir}`)}
Environment=${quoted(`PATH=${input.path}`)}
Restart=on-failure
# Runs that are under way are not stopped with the scheduler.
KillMode=process

[Install]
WantedBy=default.target
`;
}

/** Installs or removes the systemd user unit. */
export async function autostartDaemon(input: {
  on: boolean;
  alran: readonly string[];
  dataDir: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** `systemctl --user <args>`; returns what went wrong. */
  systemctl?: (args: readonly string[]) => string | undefined;
}): Promise<string> {
  const { env, dataDir } = input;
  if ((input.platform ?? process.platform) !== 'linux') {
    throw new ScheduleError('Autostart needs systemd, which this system does not have.', 'conflict');
  }
  const run =
    input.systemctl ??
    ((args: readonly string[]) => {
      const done = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', env });
      return done.status === 0 ? undefined : (done.stderr || done.error?.message || 'failed').trim();
    });
  const systemctl = (...args: string[]): void => {
    const wrong = run(args);
    if (wrong !== undefined) throw new ScheduleError(`systemctl --user ${args.join(' ')} failed: ${wrong}`, 'conflict');
  };
  const file = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), 'systemd', 'user', UNIT);
  if (!input.on) {
    try {
      systemctl('disable', '--now', UNIT);
    } finally {
      rmSync(file, { force: true });
    }
    systemctl('daemon-reload');
    return file;
  }
  // The service becomes the one scheduler.
  await stopDaemon(dataDir);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, unitFile({ alran: input.alran, dataDir, path: env.PATH ?? '' }));
  try {
    systemctl('daemon-reload');
    systemctl('enable', '--now', UNIT);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
  return file;
}
