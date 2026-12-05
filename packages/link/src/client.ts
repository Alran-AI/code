/**
 * The Link client: connect to a session's socket, authenticate with this
 * process's registry identity, send one message, wait for the honest
 * result.
 *
 * `createCliSenderEntry` registers a transient entry for the `alran send`
 * command: the CLI process is a first-class (but not a user) sender, so the
 * receiver still authenticates it against the registry like any session.
 */

import net from 'node:net';
import { randomBytes } from 'node:crypto';

import type { LinkLimits, LinkSessionEntry, SendResult, SenderKind } from './types.js';
import { LINK_LIMITS_DEFAULTS } from './types.js';
import { decodeFrame, encodeFrame, type LinkFrame } from './protocol.js';
import type { LinkRegistry } from './registry.js';

export interface LinkClientOptions {
  socketPath: string;
  /** This process's session id (or transient cli id). */
  from: string;
  kind: SenderKind;
  token: string;
  fromName: string;
  timeoutMs?: number;
}

export class LinkClient {
  private socket: net.Socket | null = null;
  private closed = false;

  constructor(private readonly opts: LinkClientOptions) {}

  /** Send a message and wait for the honest outcome. */
  send(text: string, notifyWhenIdle = false): Promise<SendResult> {
    const timeoutMs = this.opts.timeoutMs ?? 10_000;
    const id = randomBytes(8).toString('hex');
    return new Promise<SendResult>((resolve) => {
      const socket = net.connect(this.opts.socketPath);
      this.socket = socket;
      let settled = false;
      const finish = (result: SendResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!this.closed) {
          this.closed = true;
          socket.destroy();
        }
        resolve(result);
      };
      const timer = setTimeout(
        () => finish({ outcome: 'unreachable', reason: 'timeout' }),
        timeoutMs,
      );

      socket.once('error', (error: NodeJS.ErrnoException) => {
        const reason =
          error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
            ? 'no listener'
            : `connect error: ${error.code ?? error.message}`;
        finish({ outcome: 'unreachable', reason });
      });

      socket.once('connect', () => {
        socket.write(
          encodeFrame({
            type: 'hello',
            from: this.opts.from,
            kind: this.opts.kind,
            token: this.opts.token,
          }) + '\n',
        );
        socket.write(
          encodeFrame({
            type: 'send',
            id,
            msg: {
              from: this.opts.from,
              fromName: this.opts.fromName,
              text,
              notifyWhenIdle: notifyWhenIdle || undefined,
            },
          }) + '\n',
        );
      });

      let pending = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        if (settled) return;
        pending = Buffer.concat([pending, chunk]);
        const text = pending.toString('utf8');
        pending = Buffer.alloc(0);
        if (text.includes('auth-failed')) {
          return finish({ outcome: 'unreachable', reason: 'authentication failed' });
        }
        for (const raw of text.split('\n')) {
          if (raw.length === 0) continue;
          const frame = decodeFrame(raw);
          if (frame && frame.type === 'result' && frame.id === id) {
            return finish({ outcome: frame.outcome, reason: frame.reason });
          }
        }
        // No matching result yet: keep reading until it arrives or the
        // timeout decides.
      });
    });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.socket?.destroy();
      this.socket = null;
    }
  }
}

export interface CliSenderEntryArgs {
  registry: LinkRegistry;
  name?: string;
  cwd: string;
  limits?: Pick<LinkLimits, 'maxMessageBytes'>;
}

/**
 * Register the transient entry for `alran send`. The entry lives while the
 * CLI process lives; callers should remove it on exit.
 */
export function createCliSenderEntry(args: CliSenderEntryArgs): LinkSessionEntry {
  const pid = process.pid;
  const sessionId = `cli-${pid}-${randomBytes(4).toString('hex')}`;
  const name = (args.name ?? `send-${String(pid)}`).trim().slice(0, 64);
  return {
    version: 1,
    sessionId,
    kind: 'cli',
    name,
    displayName: name,
    cwd: args.cwd,
    gitBranch: null,
    model: null,
    permissionMode: 'cli',
    permissionClass: 'asks',
    state: 'idle',
    pid,
    socketPath: args.registry.socketPath(sessionId),
    token: randomBytes(24).toString('hex'),
    updatedAt: Date.now(),
  };
}

/**
 * High-level send: resolve the target by name/id, authenticate as `sender`,
 * deliver, and return the honest outcome.
 */
export async function sendToSession(args: {
  registry: LinkRegistry;
  targetQuery: string;
  sender: LinkSessionEntry;
  text: string;
  notifyWhenIdle?: boolean;
  timeoutMs?: number;
}): Promise<SendResult> {
  const target = args.registry.resolve(args.targetQuery);
  if (!target) {
    return { outcome: 'unreachable', reason: 'no session matches that name or id' };
  }
  if (args.registry.isStale(target)) {
    return { outcome: 'unreachable', reason: 'session is stale (dead pid or missing socket)' };
  }
  const client = new LinkClient({
    socketPath: target.socketPath,
    from: args.sender.sessionId,
    kind: args.sender.kind,
    token: args.sender.token,
    fromName: args.sender.displayName,
    timeoutMs: args.timeoutMs,
  });
  try {
    return await client.send(args.text, args.notifyWhenIdle ?? false);
  } catch (error) {
    return { outcome: 'unreachable', reason: String(error) };
  }
}

export const LINK_DEFAULT_TIMEOUT_MS = 10_000;
export { LINK_LIMITS_DEFAULTS as LINK_DEFAULTS_FOR_CLIENT };
export type { LinkFrame };
