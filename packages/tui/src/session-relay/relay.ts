import process from 'node:process';
import type net from 'node:net';

import {
  daemonSpawnCommand,
  ensureSessionHost,
  errorMessage,
  openAttachConnection,
  openControlConnection,
  type SessionHostControlClient,
} from '../daemon/client.js';

/**
 * The foreground side of a background session: a thin relay between the local
 * terminal and the session host daemon. This process owns no agent state; when it
 * exits (or the SSH connection drops), the session keeps running in the daemon.
 *
 * Input handling is byte-transparent except for the detach keys: `ctrl+c` and
 * the tmux-style prefix `ctrl+b d` both detach locally (the session keeps
 * running in the host). To stop a session on purpose, use `alran sessions stop`.
 */

export const DETACH_PREFIX = '\x02'; // ctrl+b
export const DETACH_KEY = 'd';
/** `ctrl+c` detaches in background mode instead of killing the session. */
export const DETACH_CTRL_C = '\x03';

export interface SessionRelayTerminal {
  isTTY?: boolean;
  setRawMode?(mode: boolean): boolean;
  resume?(): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'close' | 'error', listener: () => void): unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
  columns?: number;
  rows?: number;
}

export interface SessionRelayOutput {
  write(data: Buffer | string): boolean;
}

export interface RunSessionRelayOptions {
  readonly dataDir: string;
  readonly version: string;
  readonly sessionId?: string;
  readonly create?: { readonly cwd?: string; readonly args: readonly string[]; readonly label?: string };
  readonly stdin?: SessionRelayTerminal;
  readonly stdout?: SessionRelayOutput;
  readonly environment?: NodeJS.ProcessEnv;
  readonly term?: string;
  /** Called instead of process.exit in tests. */
  readonly exit?: (code: number) => void;
  readonly print?: (message: string) => void;
  readonly spawnCommand?: { readonly execPath: string; readonly cliEntry: string };
}

export interface SessionRelayResult {
  readonly exitCode: number;
  readonly sessionId?: string;
  readonly detached?: boolean;
  readonly ended?: boolean;
}

/**
 * Runs the relay until the session ends, the client detaches, or an error makes
 * continuing impossible. Resolves with the outcome; the provided `exit` runs with
 * the same exit code (tests may observe the promise instead of exiting).
 */
export async function runSessionRelay(options: RunSessionRelayOptions): Promise<SessionRelayResult> {
  const stdin = options.stdin ?? (process.stdin as unknown as SessionRelayTerminal);
  const stdout = options.stdout ?? (process.stdout as unknown as SessionRelayOutput);
  const environment = options.environment ?? process.env;
  const print = options.print ?? ((message: string) => process.stderr.write(`${message}\n`));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const term = options.term ?? environment.TERM ?? 'xterm-256color';
  const cols = Math.max(1, stdin.columns ?? 80);
  const rows = Math.max(1, stdin.rows ?? 24);

  let outcomeResolver: () => void = () => undefined;
  const outcome = new Promise<void>((resolve) => {
    outcomeResolver = resolve;
  });

  let socketPath: string;
  try {
    socketPath = await ensureSessionHost({
      dataDir: options.dataDir,
      version: options.version,
      spawnCommand: options.spawnCommand ?? daemonSpawnCommand(),
      environment,
    });
  } catch (error) {
    print(errorMessage(error));
    return { exitCode: 1 };
  }

  const clientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let control: SessionHostControlClient;
  try {
    control = await openControlConnection({ socketPath, clientId, timeoutMs: 5_000 });
  } catch (error) {
    print(`Could not reach the Alran session host: ${errorMessage(error)}`);
    return { exitCode: 1 };
  }

  let attach: { reply: { ok: boolean; sessionId?: string }; socket: net.Socket };
  let rawMode = false;
  let detachPrefixPending = false;
  let settled = false;
  let result: SessionRelayResult | undefined;
  let detachInFlight = false;

  const restoreTerminal = (): void => {
    if (rawMode && stdin.setRawMode) {
      try {
        stdin.setRawMode(false);
      } catch {
        // Terminal already gone.
      }
    }
    rawMode = false;
  };

  const finish = (nextResult: SessionRelayResult): void => {
    if (settled) return;
    settled = true;
    result = nextResult;
    restoreTerminal();
    process.off('SIGWINCH', onResize);
    try {
      stdin.off?.('data', onInput);
    } catch {
      // Best effort.
    }
    try {
      control.close();
    } catch {
      // Best effort.
    }
    outcomeResolver();
    exit(nextResult.exitCode);
  };

  const detach = (): void => {
    if (settled || detachInFlight) return;
    detachInFlight = true;
    void control
      .request('detach', { clientId })
      .catch(() => undefined)
      .finally(() => {
        print('Detached. The session keeps running in the background.');
        finish({ exitCode: 0, sessionId: attach.reply.sessionId, detached: true });
      });
  };

  const onInput = (chunk: Buffer | string): void => {
    if (settled) return;
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let forwarded = '';
    for (const char of text) {
      if (detachPrefixPending && char === DETACH_KEY) {
        detach();
        return;
      }
      if (char === DETACH_CTRL_C) {
        detach();
        return;
      }
      detachPrefixPending = char === DETACH_PREFIX;
      forwarded += char;
    }
    if (forwarded) {
      try {
        attach.socket.write(forwarded);
      } catch {
        // The session host is gone; the close listener finishes the relay.
      }
    }
  };

  const onResize = (): void => {
    if (settled) return;
    void control
      .request('resize', {
        clientId,
        cols: Math.max(1, stdin.columns ?? 80),
        rows: Math.max(1, stdin.rows ?? 24),
      })
      .catch(() => undefined);
  };

  const onSessionGone = (): void => {
    if (settled || detachInFlight) return;
    print('The session has ended.');
    finish({ exitCode: 0, sessionId: attach.reply.sessionId, ended: true });
  };

  try {
    attach = await openAttachConnection(
      {
        socketPath,
        clientId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.create ? { create: options.create } : {}),
        cols,
        rows,
        term,
      },
      (data: Buffer) => {
        if (!settled) stdout.write(data);
      },
    );
  } catch (error) {
    print(`Could not attach to the session: ${errorMessage(error)}`);
    return { exitCode: 1 };
  }

  // From here the terminal is byte-transparent; wire input, resize and shutdown.
  if (stdin.setRawMode) {
    try {
      stdin.setRawMode(true);
      rawMode = true;
    } catch {
      print('The local terminal does not support raw mode; input will be line-buffered.');
    }
  }
  stdin.resume?.();
  stdin.on('data', onInput);
  process.on('SIGWINCH', onResize);
  attach.socket.on('close', onSessionGone);
  attach.socket.on('error', onSessionGone);

  await outcome;
  return result ?? { exitCode: 1 };
}
