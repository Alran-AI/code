/**
 * The per-session Link server: one Unix-socket listener per live session.
 *
 * Protocol per connection:
 *   client -> hello {from, kind, token}
 *   server verifies `from` against the shared registry (entry exists, token
 *   matches, pid alive) before accepting anything. Sender identity is
 *   therefore always connection + registry, never a field the receiver can
 *   trust blindly.
 *   client -> send {id, msg}   /  notice {notice}
 *   server -> result {id, outcome, reason?}
 *
 * The server only ever calls the injected `deliver` port (steer/send into
 * the session's conversation input). It exposes no permission replies, no
 * shell and no file access: a Link message can never be user consent.
 */

import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';

import type {
  HeldMessage,
  InboundPolicy,
  LinkLimits,
  LinkPermissionClass,
  LinkSessionEntry,
  LinkState,
} from './types.js';
import { buildLinkEnvelope } from './types.js';
import { decideInbound } from './policy.js';
import { SendRateLimiter, validateMessageText } from './limits.js';
import { LoopGuard } from './loop-guard.js';
import { decodeFrame, encodeFrame, splitFrames, type LinkFrame, type LinkNotice } from './protocol.js';
import type { LinkLogger } from './log.js';
import type { LinkRegistry } from './registry.js';

export interface LinkDeliverArgs {
  fromId: string;
  fromName: string;
  /** The original text, for logging and tool results. */
  text: string;
  /** The enveloped text that reaches the model. */
  envelope: string;
  kind: 'message' | 'notice';
}

export interface LinkServerPorts {
  /**
   * Deliver the message into the session (busy: steer between tool calls;
   * idle: start a new turn). Must never throw for policy reasons; errors
   * mean the delivery itself failed.
   */
  deliver(args: LinkDeliverArgs): Promise<void>;
  /** A message was held for user approval (TUI dialog). */
  onHeld(held: HeldMessage): void;
  /** The loop guard tripped: the session stopped answering Link messages. */
  onLoopStopped(turns: number): void;
  /** Ask the host to persist an entry patch (state, name, ...). */
  onEntryUpdate?(patch: Partial<LinkSessionEntry>): void;
}

export interface LinkServerOptions {
  /** This session's registry entry (socketPath + token are read from it). */
  entry: () => LinkSessionEntry;
  registry: LinkRegistry;
  logger: LinkLogger;
  limits: LinkLimits;
  inbound: () => InboundPolicy | undefined;
  permissionClass: () => LinkPermissionClass;
  loopGuard: LoopGuard;
  ports: LinkServerPorts;
  clock?: () => number;
  random?: () => string;
  /** Auth window per connection. */
  authTimeoutMs?: number;
}

interface ConnState {
  authenticated: { from: string } | null;
  rest: Buffer;
  authTimer: NodeJS.Timeout | null;
}

interface PendingNotice {
  id: string;
  from: string;
  fromName: string;
  expiresAt: number;
  sent: boolean;
}

const AUTH_FAILED = 'auth-failed\n';
const PROTOCOL_ERROR = 'protocol-error\n';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export class LinkServer {
  private readonly clock: () => number;
  private readonly random: () => string;
  private readonly rate: SendRateLimiter;
  private server: net.Server | null = null;
  private readonly conns = new Map<net.Socket, ConnState>();
  private held: HeldMessage[] = [];
  private readonly pendingNotices = new Map<string, PendingNotice>();
  private inFlight = 0;
  private stopped = false;

  constructor(private readonly opts: LinkServerOptions) {
    this.clock = opts.clock ?? (() => Date.now());
    this.random = opts.random ?? (() => Math.random().toString(36).slice(2, 10));
    this.rate = new SendRateLimiter(opts.limits, this.clock);
  }

  get socketPath(): string {
    return this.opts.entry().socketPath;
  }

  start(): Promise<void> {
    this.opts.registry.init();
    // A leftover socket from a crashed run is ours to replace: the entry is
    // keyed by session id and only this process owns this session id. The
    // entry file itself is owned by the host and stays untouched.
    this.opts.registry.removeSocket(this.opts.entry().sessionId);
    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;
    return new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        server.on('error', (error) =>
          this.opts.logger.append({
            kind: 'error',
            from: this.opts.entry().sessionId,
            fromName: this.opts.entry().displayName,
            to: this.opts.entry().sessionId,
            toName: this.opts.entry().displayName,
            outcome: 'unreachable',
            text: `socket error: ${error.message}`,
          }),
        );
        resolve();
      });
    });
  }

  async stop(noticeKind: 'idle' | 'exited' = 'exited'): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.fireNotices(noticeKind);
    for (const socket of this.conns.keys()) socket.destroy();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.opts.registry.removeEntry(this.opts.entry().sessionId);
  }

  setState(state: LinkState): void {
    this.opts.ports.onEntryUpdate?.({ state });
    if (state === 'idle') void this.fireNotices('idle');
  }

  listHeld(): HeldMessage[] {
    this.pruneExpiredHeld();
    return [...this.held];
  }

  pendingNoticeCount(): number {
    return [...this.pendingNotices.values()].filter((n) => !n.sent).length;
  }

  /** TUI dialog decision for a held message. */
  decideHeld(id: string, approve: boolean): boolean {
    this.pruneExpiredHeld();
    const index = this.held.findIndex((h) => h.id === id);
    if (index < 0) return false;
    const [held] = this.held.splice(index, 1);
    if (!approve) {
      this.opts.logger.append({
        kind: 'message',
        from: held.from,
        fromName: held.fromName,
        to: this.opts.entry().sessionId,
        toName: this.opts.entry().displayName,
        outcome: 'held-denied',
        text: held.text,
      });
      return true;
    }
    void this.deliverText(held.from, held.fromName, held.text, {
      kind: 'message',
      logOutcome: 'held-approved',
    });
    return true;
  }

  // ---------------------------------------------------------------- internals

  private async deliverText(
    fromId: string,
    fromName: string,
    text: string,
    opts: { kind: 'message' | 'notice'; logOutcome: 'delivered' | 'held-approved' },
  ): Promise<boolean> {
    if (this.opts.loopGuard.isStopped()) {
      this.opts.logger.append({
        kind: 'error',
        from: fromId,
        fromName,
        to: this.opts.entry().sessionId,
        toName: this.opts.entry().displayName,
        outcome: 'refused',
        text: `loop guard active: message not delivered (${text.slice(0, 120)})`,
      });
      return false;
    }
    try {
      await this.opts.ports.deliver({
        fromId,
        fromName,
        text,
        envelope: buildLinkEnvelope(fromName, fromId, text),
        kind: opts.kind,
      });
      this.opts.logger.append({
        kind: opts.kind,
        from: fromId,
        fromName,
        to: this.opts.entry().sessionId,
        toName: this.opts.entry().displayName,
        outcome: opts.logOutcome,
        text,
      });
      return true;
    } catch (error) {
      this.opts.logger.append({
        kind: 'error',
        from: fromId,
        fromName,
        to: this.opts.entry().sessionId,
        toName: this.opts.entry().displayName,
        outcome: 'refused',
        text: `delivery failed: ${String(error)}`,
      });
      return false;
    }
  }

  private onConnection(socket: net.Socket): void {
    const state: ConnState = {
      authenticated: null,
      rest: Buffer.alloc(0),
      authTimer: setTimeout(() => {
        socket.write(AUTH_FAILED);
        socket.destroy();
      }, this.opts.authTimeoutMs ?? 5000),
    };
    this.conns.set(socket, state);

    socket.on('data', (chunk) => {
      state.rest = Buffer.concat([state.rest, chunk]);
      const { frames, rest, overflow } = splitFrames(state.rest);
      if (overflow) {
        socket.write(PROTOCOL_ERROR);
        socket.destroy();
        return;
      }
      state.rest = rest;
      for (const line of frames) {
        const frame = decodeFrame(line);
        if (!frame) {
          socket.write(PROTOCOL_ERROR);
          socket.destroy();
          return;
        }
        const done = this.handleFrame(socket, state, frame);
        if (done === 'close') {
          socket.end();
          return;
        }
        if (done === 'destroy') {
          // Tell the peer why: a failed hello is an auth failure, anything
          // else before auth is a protocol violation.
          const marker = frame.type === 'hello' ? AUTH_FAILED : PROTOCOL_ERROR;
          socket.write(marker);
          socket.destroy();
          return;
        }
      }
    });

    const cleanup = (): void => {
      if (state.authTimer) clearTimeout(state.authTimer);
      this.conns.delete(socket);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  /** Handle one authenticated or pending frame. */
  private handleFrame(
    socket: net.Socket,
    state: ConnState,
    frame: LinkFrame,
  ): 'continue' | 'close' | 'destroy' {
    if (frame.type === 'hello') {
      const auth = this.authenticate(state, frame);
      return auth ? 'continue' : 'destroy';
    }

    if (state.authenticated === null) {
      // A message before a verified hello is protocol abuse.
      return 'destroy';
    }

    if (frame.type === 'send') {
      void this.handleSend(frame.id, state.authenticated.from, frame.msg);
      return 'continue';
    }
    if (frame.type === 'notice') {
      void this.handleNotice(socket, frame.notice);
      return 'continue';
    }
    // result frames are client->server noise; ignore.
    return 'continue';
  }

  private authenticate(state: ConnState, frame: Extract<LinkFrame, { type: 'hello' }>): boolean {
    const entry = this.opts.registry.readEntry(frame.from);
    if (!entry || entry.kind !== frame.kind) return false;
    if (!safeEqual(entry.token, frame.token)) return false;
    if (!this.opts.registry.isLive(entry)) return false;
    state.authenticated = { from: frame.from };
    if (state.authTimer) clearTimeout(state.authTimer);
    return true;
  }

  private async handleSend(
    id: string,
    fromId: string,
    msg: Extract<LinkFrame, { type: 'send' }>['msg'],
  ): Promise<void> {
    const me = this.opts.entry();
    const respond = (outcome: 'delivered' | 'held' | 'refused' | 'unreachable', reason?: string): void => {
      for (const [socket, state] of this.conns) {
        if (state.authenticated?.from === fromId) {
          socket.write(encodeFrame({ type: 'result', id, outcome, reason }) + '\n');
        }
      }
    };
    const logRefused = (reason: string): void => {
      this.opts.logger.append({
        kind: 'message',
        from: fromId,
        fromName: msg.fromName,
        to: me.sessionId,
        toName: me.displayName,
        outcome: 'refused',
        text: `${reason}: ${msg.text.slice(0, 512)}`,
      });
    };

    if (this.stopped) return respond('unreachable', 'server stopping');

    const check = validateMessageText(msg.text, this.opts.limits);
    if (!check.ok) {
      logRefused(check.reason ?? 'invalid text');
      return respond('refused', check.reason);
    }

    if (this.opts.loopGuard.isStopped()) {
      logRefused('loop guard active (10 message-triggered turns without user input)');
      return respond('refused', 'loop-guard');
    }

    const rate = this.rate.check(fromId, msg.text);
    if (!rate.allowed) {
      logRefused(`rate limit: ${rate.reason}`);
      return respond('refused', rate.reason === 'repeat' ? 'repeat' : 'rate-limited');
    }

    if (this.held.length + this.inFlight >= this.opts.limits.queueLimit) {
      logRefused('queue full');
      return respond('refused', 'queue-full');
    }

    const senderEntry = this.opts.registry.readEntry(fromId);
    if (!senderEntry) {
      logRefused('sender not in registry');
      return respond('refused', 'sender-stale');
    }

    const decision = decideInbound({
      configured: this.opts.inbound(),
      receiver: this.opts.permissionClass(),
      sender: senderEntry.permissionClass,
    });

    if (decision === 'refuse') {
      logRefused('inbound policy refuses');
      return respond('refused', 'inbound-policy');
    }

    if (decision === 'hold') {
      if (this.held.length >= this.opts.limits.maxHeld) {
        logRefused('held queue full');
        return respond('refused', 'held-full');
      }
      const now = this.clock();
      const held: HeldMessage = {
        id: this.random(),
        from: fromId,
        fromName: msg.fromName,
        text: msg.text,
        createdAt: now,
        expiresAt: now + this.opts.limits.heldTtlMs,
      };
      this.held.push(held);
      this.opts.logger.append({
        kind: 'message',
        from: fromId,
        fromName: msg.fromName,
        to: me.sessionId,
        toName: me.displayName,
        outcome: 'held',
        text: msg.text,
      });
      this.opts.ports.onHeld(held);
      return respond('held', 'waiting for user approval');
    }

    // deliver
    this.inFlight += 1;
    try {
      const ok = await this.deliverText(fromId, msg.fromName, msg.text, {
        kind: 'message',
        logOutcome: 'delivered',
      });
      if (msg.notifyWhenIdle) this.registerNotice(fromId, msg.fromName);
      return ok ? respond('delivered') : respond('refused', 'delivery-failed');
    } catch (error) {
      this.opts.logger.append({
        kind: 'error',
        from: fromId,
        fromName: msg.fromName,
        to: me.sessionId,
        toName: me.displayName,
        outcome: 'refused',
        text: `delivery failed: ${String(error)}`,
      });
      return respond('refused', 'delivery-error');
    } finally {
      this.inFlight -= 1;
    }
  }

  /**
   * An inbound one-shot notice from the session we previously sent to. It is
   * delivered like any other Link message (enveloped, guarded, logged) and
   * the sender's connection gets a result so it knows the notice arrived.
   */
  private async handleNotice(socket: net.Socket, notice: LinkNotice): Promise<void> {
    const text =
      notice.kind === 'idle'
        ? `Session "${notice.name}" (${notice.sessionId}) is now idle.`
        : `Session "${notice.name}" (${notice.sessionId}) has exited.`;
    this.inFlight += 1;
    try {
      const ok = await this.deliverText(notice.sessionId, notice.name, text, {
        kind: 'notice',
        logOutcome: 'delivered',
      });
      socket.write(encodeFrame({ type: 'result', id: notice.sessionId, outcome: ok ? 'delivered' : 'refused' }) + '\n');
    } finally {
      this.inFlight -= 1;
    }
  }

  private registerNotice(fromId: string, fromName: string): void {
    const now = this.clock();
    const notice: PendingNotice = {
      id: this.random(),
      from: fromId,
      fromName,
      expiresAt: now + this.opts.limits.notifyTtlMs,
      sent: false,
    };
    this.pendingNotices.set(notice.id, notice);
  }

  private pruneExpiredHeld(): void {
    const now = this.clock();
    const before = this.held.length;
    this.held = this.held.filter((h) => h.expiresAt > now);
    if (this.held.length !== before) {
      this.opts.logger.append({
        kind: 'error',
        from: 'link',
        fromName: 'link',
        to: this.opts.entry().sessionId,
        toName: this.opts.entry().displayName,
        outcome: 'dropped',
        text: 'held message(s) expired without a decision',
      });
    }
  }

  /** Send pending one-shot idle notices. Each notice is sent exactly once. */
  private async fireNotices(kind: 'idle' | 'exited'): Promise<void> {
    const now = this.clock();
    for (const [id, notice] of [...this.pendingNotices.entries()]) {
      if (notice.sent) continue;
      if (now > notice.expiresAt) {
        this.pendingNotices.delete(id);
        this.opts.logger.append({
          kind: 'notice',
          from: this.opts.entry().sessionId,
          fromName: this.opts.entry().displayName,
          to: notice.from,
          toName: notice.fromName,
          outcome: 'notice-expired',
        });
        continue;
      }
      notice.sent = true;
      const ok = await this.sendNoticeToSender(notice, kind);
      this.opts.logger.append({
        kind: 'notice',
        from: this.opts.entry().sessionId,
        fromName: this.opts.entry().displayName,
        to: notice.from,
        toName: notice.fromName,
        outcome: ok ? 'notice-sent' : 'notice-lost',
      });
    }
  }

  /** Connect to the sender's socket, authenticate, deliver the notice. */
  private sendNoticeToSender(notice: PendingNotice, kind: 'idle' | 'exited'): Promise<boolean> {
    const me = this.opts.entry();
    return new Promise<boolean>((resolve) => {
      const senderEntry = this.opts.registry.readEntry(notice.from);
      if (!senderEntry || this.opts.registry.isStale(senderEntry)) {
        resolve(false);
        return;
      }
      const socket = net.connect(senderEntry.socketPath);
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 5000);
      socket.once('connect', () => {
        socket.write(
          encodeFrame({ type: 'hello', from: me.sessionId, kind: me.kind, token: me.token }) + '\n',
        );
        socket.write(
          encodeFrame({ type: 'notice', notice: { kind, sessionId: me.sessionId, name: me.displayName } }) +
            '\n',
        );
      });
      socket.once('data', (chunk) => {
        const ok = chunk.toString('utf8').includes('"outcome":"delivered"');
        finish(ok);
      });
      socket.once('error', () => finish(false));
      socket.once('close', () => {
        clearTimeout(timer);
        finish(false);
      });
    });
  }
}
