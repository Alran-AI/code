import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { runSessionRelay, type SessionRelayOutput, type SessionRelayTerminal } from '../session-relay/relay.js';

/**
 * Routes an interactive launch through the background session host: the daemon
 * owns the PTY session, the foreground process is a thin relay. If the host
 * cannot take the session over (broken installation, no PTY support), the
 * caller falls back to the classic in-process TUI, so background sessions are
 * a progressive enhancement rather than a hard dependency.
 */

export interface RunBackgroundInteractiveLaunchOptions {
  /** The original interactive argv (everything after `alran`). */
  readonly rawArgs: readonly string[];
  readonly version: string;
  readonly workspaceDir?: string;
  /** Terminal the relay talks to; defaults to the current process. */
  readonly stdin?: SessionRelayTerminal;
  readonly stdout?: SessionRelayOutput;
  /** Called with the relay's exit code instead of process.exit. */
  readonly exit?: (code: number) => void;
}

export interface BackgroundLaunchOutcome {
  /** True when the relay finished (successfully or with a handled error). */
  readonly handled: boolean;
  readonly exitCode: number;
  /** The hosted session the relay created or joined, when it ran at all. */
  readonly sessionId?: string;
  /** Set when the host could not take the session over and the TUI must run in-process. */
  readonly fallbackToInProcess?: boolean;
  readonly fallbackReason?: string;
}

export async function runBackgroundInteractiveLaunch(
  options: RunBackgroundInteractiveLaunchOptions,
): Promise<BackgroundLaunchOutcome> {
  let dataDir: string;
  try {
    dataDir = await prepareTuiDataDir();
  } catch (error) {
    return {
      handled: false,
      exitCode: 1,
      fallbackToInProcess: true,
      fallbackReason: errorMessageOf(error),
    };
  }
  const result = await runSessionRelay({
    dataDir,
    version: options.version,
    create: {
      args: [...options.rawArgs],
      cwd: options.workspaceDir ?? process.cwd(),
    },
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
    ...(options.exit ? { exit: options.exit } : {}),
  });
  if (result.exitCode === 0) {
    return { handled: true, exitCode: 0, ...(result.sessionId ? { sessionId: result.sessionId } : {}) };
  }
  // Non-zero without a session id means the hosted session never really ran
  // (attach or host startup failed): fall back to the in-process TUI so the
  // user still gets a working terminal.
  return {
    handled: true,
    exitCode: result.exitCode,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    fallbackToInProcess: !result.sessionId,
    fallbackReason: 'background session could not be attached',
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
