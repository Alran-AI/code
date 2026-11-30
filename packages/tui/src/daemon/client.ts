import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';

import {
  encodeSessionHostLine,
  type SessionHostDaemonInfo,
  type SessionHostSessionInfo,
  type SessionHostState,
} from './protocol.js';
import { sessionHostSocketPath } from './paths.js';

/**
 * Client side of the background session host: a line-oriented control client,
 * an attach (relay) connection, and the auto-start logic that spawns the daemon
 * on demand.
 */

export interface SessionHostControlReply {
  readonly ok: boolean;
  readonly error?: string;
  readonly daemon?: SessionHostDaemonInfo;
  readonly state?: SessionHostState;
  readonly sessions?: readonly SessionHostSessionInfo[];
  readonly sessionId?: string;
  readonly label?: string;
}

export interface SessionHostControlClient {
  readonly clientId: string;
  request(
    op: 'ping' | 'status' | 'list' | 'stop' | 'label' | 'resize' | 'switch' | 'detach' | 'shutdown',
    params?: Record<string, unknown>,
  ): Promise<SessionHostControlReply>;
  close(): void;
}

interface PendingRequest {
  resolve: (reply: SessionHostControlReply) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface OpenControlConnectionOptions {
  readonly socketPath: string;
  readonly clientId?: string;
  readonly timeoutMs?: number;
  readonly connect?: (path: string) => net.Socket;
}

export function openControlConnection(options: OpenControlConnectionOptions): Promise<SessionHostControlClient> {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const clientId = options.clientId ?? randomUUID();
  const connect = options.connect ?? ((path: string) => net.connect(path));
  return new Promise<SessionHostControlClient>((resolve, reject) => {
    const socket = connect(options.socketPath);
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('session host did not answer')), timeoutMs);
    timer.unref?.();
    socket.setEncoding('utf8');
    let lineBuffer = '';
    let helloSeen = false;
    const pending = new Map<number, PendingRequest>();
    let nextId = 1;

    const client: SessionHostControlClient = {
      clientId,
      request(op, params) {
        const id = nextId++;
        return new Promise<SessionHostControlReply>((res, rej) => {
          const requestTimer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`session host request "${op}" timed out`));
          }, timeoutMs);
          requestTimer.unref?.();
          pending.set(id, { resolve: res, reject: rej, timer: requestTimer });
          socket.write(encodeSessionHostLine({ id, op, clientId, ...(params ?? {}) }));
        });
      },
      close() {
        socket.end();
      },
    };

    socket.on('connect', () => {
      socket.write(encodeSessionHostLine({ op: 'hello', clientId }));
    });
    socket.on('data', (chunk: string) => {
      lineBuffer += chunk;
      let newline: number;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        if (!line.trim()) continue;
        let reply: { id?: number } & SessionHostControlReply;
        try {
          reply = JSON.parse(line) as { id?: number } & SessionHostControlReply;
        } catch {
          continue;
        }
        if (!helloSeen) {
          helloSeen = true;
          if (!reply.ok) {
            fail(new Error(reply.error ?? 'session host rejected the connection'));
            return;
          }
          clearTimeout(timer);
          settled = true;
          resolve(client);
        } else if (typeof reply.id === 'number') {
          const waiter = pending.get(reply.id);
          if (waiter) {
            pending.delete(reply.id);
            clearTimeout(waiter.timer);
            waiter.resolve(reply);
          }
        }
      }
    });
    socket.on('error', (error: Error) => fail(error));
    socket.on('close', () => {
      for (const [id, waiter] of pending) {
        pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error('session host connection closed'));
      }
      if (!settled) fail(new Error('session host connection closed'));
    });
  });
}

export interface AttachReply {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly label?: string;
  readonly error?: string;
}

export interface OpenAttachConnectionOptions {
  readonly socketPath: string;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly create?: { readonly cwd?: string; readonly args: readonly string[]; readonly label?: string };
  readonly cols: number;
  readonly rows: number;
  readonly term?: string;
  readonly timeoutMs?: number;
  readonly connect?: (path: string) => net.Socket;
}

/**
 * Open a relay connection. The first line on the socket is a JSON acknowledgement;
 * everything after it is raw PTY output. `onRaw` receives raw bytes after the
 * acknowledgement. The returned socket is used to forward terminal input.
 */
export function openAttachConnection(
  options: OpenAttachConnectionOptions,
  onRaw: (data: Buffer) => void,
): Promise<{ readonly reply: AttachReply; readonly socket: net.Socket }> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const connect = options.connect ?? ((path: string) => net.connect(path));
  return new Promise<{ reply: AttachReply; socket: net.Socket }>((resolve, reject) => {
    const socket = connect(options.socketPath);
    let settled = false;
    const timer = setTimeout(() => fail(new Error('session host did not accept the attach')), timeoutMs);
    timer.unref?.();
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.setEncoding('utf8');
    let lineBuffer = '';
    socket.on('data', (chunk: string) => {
      if (settled) {
        onRaw(Buffer.from(chunk, 'utf8'));
        return;
      }
      lineBuffer += chunk;
      const newline = lineBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = lineBuffer.slice(0, newline);
      const remainder = lineBuffer.slice(newline + 1);
      let reply: AttachReply;
      try {
        reply = JSON.parse(line) as AttachReply;
      } catch {
        fail(new Error('session host sent an invalid attach reply'));
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (reply.ok) {
        socket.setEncoding(undefined);
        resolve({ reply, socket });
        if (remainder) onRaw(Buffer.from(remainder, 'utf8'));
      } else {
        socket.destroy();
        reject(new Error(reply.error ?? 'attach failed'));
      }
    });
    socket.on('error', (error: Error) => fail(error));
    socket.on('close', () => {
      if (!settled) fail(new Error('session host connection closed'));
    });
    const header: Record<string, unknown> = {
      op: 'attach',
      clientId: options.clientId,
      cols: options.cols,
      rows: options.rows,
      ...(options.term ? { term: options.term } : {}),
    };
    if (options.sessionId) header.sessionId = options.sessionId;
    if (options.create) header.create = options.create;
    socket.write(encodeSessionHostLine(header));
  });
}

export function attachSocketWrite(socket: net.Socket, data: string): void {
  try {
    socket.write(data);
  } catch {
    // The session or the host is gone; the close listener owns shutdown.
  }
}

export interface HeadlessAttachHandle {
  readonly sessionId: string;
  close(): void;
}

/**
 * Attach to a session without a local terminal: the PTY session runs, its output
 * is discarded, and no input is fed. Used by the background handoff helper so a
 * standalone TUI can be continued by the host after it exits.
 */
export async function holdHeadlessAttach(options: {
  readonly socketPath: string;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly create?: { readonly cwd?: string; readonly args: readonly string[]; readonly label?: string };
}): Promise<HeadlessAttachHandle> {
  const handle = await openAttachConnection(
    {
      socketPath: options.socketPath,
      clientId: options.clientId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.create ? { create: options.create } : {}),
      cols: 80,
      rows: 24,
      term: 'xterm-256color',
    },
    () => undefined,
  );
  handle.socket.on('error', () => undefined);
  return {
    sessionId: handle.reply.sessionId ?? '',
    close: () => {
      try {
        handle.socket.end();
      } catch {
        // Already gone.
      }
    },
  };
}

export interface EnsureSessionHostOptions {
  readonly dataDir: string;
  readonly version: string;
  readonly spawnCommand: { readonly execPath: string; readonly cliEntry: string };
  readonly startTimeoutMs?: number;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
  readonly environment?: NodeJS.ProcessEnv;
  readonly spawnDetached?: (
    command: string,
    args: readonly string[],
    options: { detached: boolean; stdio: 'ignore'; env: NodeJS.ProcessEnv },
  ) => { unref(): void };
}

/**
 * Make sure a session host is running: reuse a live daemon, otherwise spawn a
 * detached one and wait until it answers. Returns the socket path.
 */
export async function ensureSessionHost(options: EnsureSessionHostOptions): Promise<string> {
  const socketPath = sessionHostSocketPath(options.dataDir);
  const startTimeoutMs = options.startTimeoutMs ?? 15_000;
  const firstAttempt = await tryHello(socketPath, 1_500).catch(() => undefined);
  if (firstAttempt) return socketPath;

  const spawnDetached =
    options.spawnDetached ??
    ((command, args, spawnOptions) =>
      spawn(command, [...args], { detached: true, stdio: 'ignore', env: spawnOptions.env }) as unknown as {
        unref(): void;
      });
  const environment = options.environment ?? process.env;
  try {
    const child = spawnDetached(
      options.spawnCommand.execPath,
      [options.spawnCommand.cliEntry, 'daemon', '--internal'],
      { detached: true, stdio: 'ignore', env: environment },
    );
    child.unref();
    options.logger?.info(
      { pid: (child as { pid?: number }).pid, socketPath },
      'session host start requested',
    );
  } catch (error) {
    options.logger?.warn({ error }, 'session host spawn failed');
    throw new Error(`Could not start the Alran session host: ${errorMessage(error)}`);
  }

  const deadline = Date.now() + startTimeoutMs;
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(
        'The Alran session host did not come up in time. Check the data directory ' +
          `(${options.dataDir}) for a corrupt run/daemon state and retry, or disable background sessions with ALRAN_BG_DISABLE=1.`,
      );
    }
    const alive = await tryHello(socketPath, 1_000).catch(() => false);
    if (alive) return socketPath;
    await sleep(150);
  }
}

export function daemonSpawnCommand(): { execPath: string; cliEntry: string } {
  return {
    execPath: process.execPath,
    cliEntry: process.argv[1] ?? 'alran',
  };
}

async function tryHello(socketPath: string, timeoutMs: number): Promise<boolean> {
  const client = await openControlConnection({
    socketPath,
    timeoutMs,
    clientId: `probe-${randomUUID()}`,
  });
  client.close();
  return true;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
