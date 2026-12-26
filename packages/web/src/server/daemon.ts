/**
 * One web server per user, in the background: a pid file says who it is, a state
 * file where it listens. Closing a terminal stops nothing.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { formatPidFile, parsePidFile } from '@alran/config';

import { readOrCreateToken } from './auth.js';
import { addressHost, startWebServer, webDirectory, type WebServerOptions } from './server.js';
import type { Settings } from './settings.js';

export interface State {
  pid: number;
  host: string;
  port: number;
  wantedPort: number;
  version: string;
  /** When the kernel says this process started; a reused number has another one. */
  startTicks?: string;
}

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 10_000;

export const pidFile = (dataDir: string): string => path.join(dataDir, 'web.pid');
export const stateFile = (dataDir: string): string => path.join(webDirectory(dataDir), 'state.json');
export const logFile = (dataDir: string): string => path.join(webDirectory(dataDir), 'web.log');
const UNIT = 'alran-web.service';

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function startTicks(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

export function readState(dataDir: string): State | undefined {
  try {
    return JSON.parse(readFileSync(stateFile(dataDir), 'utf8')) as State;
  } catch {
    return undefined;
  }
}

/** The running server of this data directory, if there is one. */
export function running(dataDir: string): State | undefined {
  let pid: number | undefined;
  try {
    pid = parsePidFile(readFileSync(pidFile(dataDir), 'utf8'))?.pid;
  } catch {
    return undefined;
  }
  const state = readState(dataDir);
  if (!pid || !alive(pid) || state?.pid !== pid) return undefined;
  // A number that was handed to another program after a restart is not ours.
  const ticks = startTicks(pid);
  return ticks && state.startTicks && ticks !== state.startTicks ? undefined : state;
}

export function loginUrl(dataDir: string, state: Pick<State, 'host' | 'port'>): string {
  const token = readOrCreateToken(webDirectory(dataDir));
  return `http://${addressHost(state.host)}:${state.port}/login?token=${token}`;
}

/** Runs the server in this process until it is told to end. */
export async function serveForeground(
  options: WebServerOptions,
  write: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const { dataDir } = options;
  const other = running(dataDir);
  if (other && other.pid !== process.pid) {
    throw new Error(`alran web is already running (process ${other.pid}). Stop it with \`alran web stop\`.`);
  }
  mkdirSync(webDirectory(dataDir), { recursive: true, mode: 0o700 });
  // Only one of two starts at the same moment gets the pid file.
  try {
    writeFileSync(pidFile(dataDir), formatPidFile(process.pid, 'cli'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (running(dataDir)) throw new Error('alran web is already starting.', { cause: error });
    writeFileSync(pidFile(dataDir), formatPidFile(process.pid, 'cli'), { mode: 0o600 });
  }
  const remove = (): void => {
    if (readState(dataDir)?.pid === process.pid) rmSync(stateFile(dataDir), { force: true });
    try {
      if (parsePidFile(readFileSync(pidFile(dataDir), 'utf8'))?.pid === process.pid) {
        rmSync(pidFile(dataDir), { force: true });
      }
    } catch {
      // Gone already.
    }
  };
  try {
    const server = await startWebServer(options);
    const state: State = {
      pid: process.pid,
      host: server.host,
      port: server.port,
      wantedPort: options.port,
      version: options.version,
      ...(startTicks(process.pid) ? { startTicks: startTicks(process.pid)! } : {}),
    };
    writeFileSync(`${stateFile(dataDir)}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${stateFile(dataDir)}.tmp`, stateFile(dataDir));
    write(`${new Date().toISOString()} alran web ${options.version} on ${server.url} (process ${process.pid})`);
    await new Promise<void>((done) => {
      const end = (): void => done();
      process.once('SIGINT', end);
      process.once('SIGTERM', end);
      signal?.addEventListener('abort', end, { once: true });
    });
    await server.close();
  } finally {
    remove();
  }
}

export interface Started {
  readonly state: State;
  readonly already: boolean;
}

/** Starts the server in the background and returns when it listens. */
export async function startBackground(input: {
  dataDir: string;
  settings: Settings;
  alran: readonly string[];
  env: NodeJS.ProcessEnv;
}): Promise<Started> {
  const { dataDir, settings, env } = input;
  const current = running(dataDir);
  if (current) return { state: current, already: true };
  mkdirSync(webDirectory(dataDir), { recursive: true, mode: 0o700 });
  const file = logFile(dataDir);
  try {
    if (statSync(file).size > 5 * 1024 * 1024) renameSync(file, `${file}.1`);
  } catch {
    // No log yet.
  }
  const out = openSync(file, 'a', 0o600);
  const [program = 'alran', ...first] = input.alran;
  const child = spawn(
    program,
    [...first, 'web', '--foreground', '--host', settings.host, '--port', String(settings.port)],
    {
      detached: true,
      stdio: ['ignore', out, out],
      // A folder that answers slowly holds one of these threads: have more than the default four.
      env: { ...env, UV_THREADPOOL_SIZE: env.UV_THREADPOOL_SIZE ?? '16' },
      cwd: env.HOME || homedir(),
    },
  );
  closeSync(out);
  let ended = false;
  child.on('exit', () => (ended = true));
  child.on('error', () => (ended = true));
  child.unref();
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until; await sleep(100)) {
    const state = readState(dataDir);
    if (state && state.pid === child.pid) return { state, already: false };
    if (ended) break;
  }
  if (!ended) child.kill('SIGTERM');
  throw new Error(`alran web did not start.\n${tailLog(dataDir, 15)}`);
}

export async function stopRunning(dataDir: string): Promise<State | undefined> {
  const state = running(dataDir);
  if (!state) return undefined;
  process.kill(state.pid, 'SIGTERM');
  for (const until = Date.now() + STOP_TIMEOUT_MS; Date.now() < until; await sleep(100)) {
    if (!alive(state.pid)) break;
  }
  if (alive(state.pid)) process.kill(state.pid, 'SIGKILL');
  rmSync(pidFile(dataDir), { force: true });
  rmSync(stateFile(dataDir), { force: true });
  return state;
}

export function tailLog(dataDir: string, lines = 100): string {
  try {
    const file = logFile(dataDir);
    const size = statSync(file).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    const handle = openSync(file, 'r');
    readSync(handle, buffer, 0, length, size - length);
    closeSync(handle);
    return buffer.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return 'No log yet.';
  }
}

/* -------------------------------------------------------------- autostart -- */

const quoted = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;

export function unitFile(input: {
  alran: readonly string[];
  settings: Settings;
  dataDir: string;
  path: string;
}): string {
  const command = [...input.alran, 'web', '--foreground', '--host', input.settings.host, '--port', String(input.settings.port)];
  return `[Unit]
Description=Alran web control center

[Service]
ExecStart=${command.map(quoted).join(' ')}
Environment=${quoted(`ALRAN_DATA_DIR=${input.dataDir}`)}
Environment=${quoted(`PATH=${input.path}`)}
Restart=on-failure
# The scheduler and runs it may have started are not stopped with the server.
KillMode=process

[Install]
WantedBy=default.target
`;
}

export function autostart(input: {
  on: boolean;
  alran: readonly string[];
  settings: Settings;
  dataDir: string;
  env: NodeJS.ProcessEnv;
}): string {
  if (process.platform !== 'linux') throw new Error('Autostart needs systemd, which this system does not have.');
  const { env } = input;
  const file = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), 'systemd', 'user', UNIT);
  const systemctl = (...args: string[]): void => {
    const done = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', env });
    if (done.status !== 0) {
      throw new Error(`systemctl --user ${args.join(' ')} failed: ${(done.stderr || done.error?.message || '').trim()}`);
    }
  };
  if (input.on) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, unitFile({ ...input, path: env.PATH ?? '' }));
    try {
      systemctl('daemon-reload');
      systemctl('enable', '--now', UNIT);
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    return file;
  }
  try {
    systemctl('disable', '--now', UNIT);
  } finally {
    rmSync(file, { force: true });
  }
  systemctl('daemon-reload');
  return file;
}
