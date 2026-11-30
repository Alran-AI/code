import {
  daemonSpawnCommand,
  ensureSessionHost,
  errorMessage,
  holdHeadlessAttach,
} from '../daemon/client.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { runSessionRelay } from '../session-relay/relay.js';

/**
 * `alran attach [session-id]` — join a background session in the local terminal.
 * `alran bg-adopt` — internal helper that continues a standalone TUI
 * session in the background host after the original process exits.
 */

/** CLI request contract for `alran attach` (implemented by `main.ts`). */
export interface TuiAttachCliRequest {
  readonly sessionId?: string;
}

export interface RunAttachCommandOptions {
  readonly version: string;
  readonly sessionId?: string;
  readonly processRef?: {
    readonly stdin: import('node:stream').Readable;
    readonly stdout: import('node:stream').Writable;
    readonly stderr: import('node:stream').Writable;
  };
  readonly exit?: (code: number) => void;
  readonly ask?: (prompt: string) => Promise<string | undefined>;
  readonly environment?: NodeJS.ProcessEnv;
}

export async function runAttachCommand(options: RunAttachCommandOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    options.processRef?.stderr.write('Alran attach requires a TTY.\n');
    return 1;
  }
  let dataDir: string;
  try {
    dataDir = await prepareTuiDataDir();
  } catch (error) {
    options.processRef?.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }

  let sessionId = options.sessionId?.trim() || undefined;
  if (!sessionId) {
    const { resolveAttachTarget } = await import('./sessions-command.js');
    sessionId = await resolveAttachTarget({
      dataDir,
      io: {
        out: (message) => options.processRef?.stdout.write(`${message}\n`),
        ask: options.ask,
      },
    });
    if (!sessionId) return 1;
  }

  const result = await runSessionRelay({
    dataDir,
    version: options.version,
    sessionId,
    exit: options.exit,
    environment: options.environment,
  });
  return result.exitCode;
}

export interface RunBgAdoptOptions {
  readonly version: string;
  readonly sessionId: string;
  readonly parentPid: number;
  readonly environment?: NodeJS.ProcessEnv;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly waitTimeoutMs?: number;
  readonly print?: (message: string) => void;
}

/**
 * Waits until the handing-over TUI process has fully exited (so its runtime and
 * database handles are released), then starts a host session that resumes the
 * same conversation. The helper stays alive as a (headless) client; if it dies,
 * the hosted session keeps running.
 */
export async function runBgAdoptCommand(options: RunBgAdoptOptions): Promise<number> {
  const environment = options.environment ?? process.env;
  const print = options.print ?? (() => undefined);
  const isAlive =
    options.isProcessAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const waitTimeoutMs = options.waitTimeoutMs ?? 60_000;
  const deadline = Date.now() + waitTimeoutMs;
  while (isAlive(options.parentPid)) {
    if (Date.now() > deadline) {
      print('Giving up: the previous session process did not exit in time.');
      return 1;
    }
    await sleep(200);
  }

  const { prepareTuiDataDir: prepare } = await import('../runtime/data-dir.js');
  let dataDir: string;
  try {
    dataDir = await prepare();
  } catch {
    return 1;
  }
  let socketPath: string;
  try {
    socketPath = await ensureSessionHost({
      dataDir,
      version: options.version,
      spawnCommand: daemonSpawnCommand(),
      environment,
    });
  } catch (error) {
    print(errorMessage(error));
    return 1;
  }

  const handle = await holdHeadlessAttach({
    socketPath,
    clientId: `bg-adopt-${options.sessionId}`,
    create: {
      args: ['--session', options.sessionId],
      cwd: process.cwd(),
      label: `resume ${options.sessionId.slice(0, 8)}`,
    },
  }).catch((error: unknown) => {
    print(errorMessage(error));
    return undefined;
  });
  if (!handle) return 1;

  // The attach connection keeps the event loop alive while the helper waits.
  // The hosted session itself survives this process dying; the helper only
  // exists so the handoff is atomic behind the original TUI's exit.
  return await new Promise<number>((resolve) => {
    const stop = (): void => {
      handle.close();
      resolve(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}
