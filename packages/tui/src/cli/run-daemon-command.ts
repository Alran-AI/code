import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createSessionHostServer } from '../daemon/server.js';
import { daemonSpawnCommand } from '../daemon/client.js';
import { sessionHostRootDir } from '../daemon/paths.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { ALRAN_CODE_VERSION } from '../build-info.js';

/**
 * `alran daemon` (internal) — the long-lived background session host process.
 *
 * The daemon is spawned detached by the first client that needs it (`alran`,
 * `alran attach`, `alran sessions`). It ignores SIGTERM/SIGHUP on purpose
 * (tmux semantics): a terminal logout must not take running sessions with it.
 * Use `alran daemon stop` to shut it down.
 */

const LOG_NAME = 'daemon.log';
const LOG_MAX_BYTES = 1024 * 1024;

export interface RunTuiDaemonCommandDependencies {
  readonly processRef?: {
    on(event: 'SIGTERM' | 'SIGHUP', listener: () => void): unknown;
    on(event: 'uncaughtException' | 'unhandledRejection', listener: (error: unknown) => void): unknown;
    readonly pid?: number;
    exitCode?: number;
    exit(code: number): unknown;
  };
  readonly version?: string;
  readonly loadPtyModule?: () => Promise<unknown>;
  readonly prepareDataDir?: typeof prepareTuiDataDir;
  readonly spawnCommand?: { readonly execPath: string; readonly cliEntry: string };
}

export function createSessionHostLogger(logPath: string): {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
} {
  let directoryReady = false;
  const write = (level: string, fields: Record<string, unknown>, message: string): void => {
    try {
      if (!directoryReady) {
        mkdirSync(dirname(logPath), { recursive: true });
        directoryReady = true;
      }
      if (existsSync(logPath) && statSync(logPath).size > LOG_MAX_BYTES) {
        writeFileSync(logPath, '', 'utf8');
      }
      appendFileSync(logPath, `${new Date().toISOString()} ${level} ${JSON.stringify({ ...fields, message })}\n`);
    } catch {
      // Logging must never break the host.
    }
  };
  return {
    info: (fields, message) => write('info', fields, message),
    warn: (fields, message) => write('warn', fields, message),
    error: (fields, message) => write('error', fields, message),
  };
}

export async function runTuiDaemonCommand(dependencies: RunTuiDaemonCommandDependencies = {}): Promise<number> {
  const processRef = dependencies.processRef ?? process;
  const version = dependencies.version ?? ALRAN_CODE_VERSION;
  // Terminal lifecycles must not terminate the host; only explicit shutdown does.
  processRef.on('SIGTERM', () => undefined);
  processRef.on('SIGHUP', () => undefined);

  const dataDir = await (dependencies.prepareDataDir ?? prepareTuiDataDir)();
  const logPath = join(sessionHostRootDir(dataDir), LOG_NAME);
  const logger = createSessionHostLogger(logPath);
  let ptyModule: unknown;
  try {
    ptyModule = await (dependencies.loadPtyModule ?? (() => import('node-pty')))();
  } catch (error) {
    logger.warn({ error: errorMessageOf(error) }, 'node-pty unavailable; session creation will fail');
  }

  const server = createSessionHostServer({
    dataDir,
    version,
    spawnCommand: dependencies.spawnCommand ?? daemonSpawnCommand(),
    ptyModule: ptyModule as import('../daemon/pty-host.js').HostPtyModule | undefined,
    logger,
  });
  try {
    await server.start();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'EADDRINUSE') {
      // A concurrent client won the race; the other daemon owns the socket.
      return 0;
    }
    logger.error({ error: errorMessageOf(error) }, 'session host failed to start');
    processRef.exitCode = 1;
    return 1;
  }
  logger.info({ pid: processRef.pid, version }, 'session host started');

  processRef.on('uncaughtException', (error: unknown) => {
    logger.error({ error: errorMessageOf(error) }, 'session host uncaught exception');
  });
  processRef.on('unhandledRejection', (error: unknown) => {
    logger.error({ error: errorMessageOf(error) }, 'session host unhandled rejection');
  });

  // The socket server keeps the event loop alive; this promise never resolves
  // until the daemon shuts down (control op `shutdown` exits the process).
  return await new Promise<number>(() => undefined);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
