/**
 * The TUI/CLI runtime host for Link.
 *
 * One host per process. It registers this process's session in the Link
 * registry, runs the per-session Unix-socket server, and delivers inbound
 * messages through the runtime's steer path with `source: 'link'` — which is
 * a machine insertion, never user input and never consent.
 *
 * The host is UI-agnostic: the TUI polls `takeNotices()` from its state-change
 * hook and renders the one-line inbound preview; headless exec can ignore it.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  LINK_LIMITS_DEFAULTS,
  LinkLogger,
  LinkRegistry,
  LinkServer,
  LoopGuard,
  buildPeerJoinNoticeText,
  disambiguateName,
  formatPeerList,
  generateLinkName,
  resolveNotifyTtlMs,
  sendToSession,
  type HeldMessage,
  type InboundPolicy,
  type LinkLogRecord,
  type LinkSessionEntry,
  type SendResult,
} from '@alran/link';

import type {
  ConversationSteerInput,
  ConversationSteerResult,
} from '@alran/local-runtime-v2/cli-service';

/** The only runtime capability Link needs: steer an inbound message in. */
export interface TuiLinkSteerPort {
  steer(input: ConversationSteerInput): Promise<ConversationSteerResult>;
}

export type LinkHostNotice =
  | { readonly kind: 'delivered'; readonly fromName: string; readonly text: string }
  | { readonly kind: 'held'; readonly heldId: string; readonly fromName: string; readonly text: string }
  | { readonly kind: 'loop-stopped'; readonly turns: number };

export interface TuiLinkHostOptions {
  /** The per-user data dir (root of v2/link/). */
  readonly dataDir: string;
  /** Steer-capable runtime; inbound messages become `source: 'link'` steers. */
  readonly runtime: TuiLinkSteerPort;
  /** `link:` config block (enabled, name, inbound, peerJoinNotice, idleNoticeAfterMinutes). */
  readonly linkConfig: {
    readonly enabled: boolean;
    readonly name?: string;
    readonly inbound?: InboundPolicy;
    /** Tell live peers about this session on first registration. Default true. */
    readonly peerJoinNotice?: boolean;
    /**
     * How long a sender's one-shot idle notice stays pending, in minutes.
     * The notice is delivered when this session next goes idle or exits and
     * expires if that never happens. Default 720 (12 h), at most 1440 (24 h).
     * See docs/link.md.
     */
    readonly idleNoticeAfterMinutes?: number;
  };
  cwd?: string;
  gitBranch?: string | null;
  model?: string | null;
  /** Permission mode of this session (maps to the permission class). */
  readonly permissionMode: string;
  /**
   * Whether this session asks before acting. Default 'asks' is the safe
   * direction: it can only make the policy table hold more, never deliver
   * more.
   */
  readonly permissionClass?: 'asks' | 'bypass';
  /**
   * Send a join notice to live peers when the session first registers.
   * Default true for interactive sessions; one-shot exec runs pass false so
   * a short-lived `alran send` does not wake every peer.
   */
  readonly sendJoinNotices?: boolean;
}

function newToken(): string {
  return randomBytes(24).toString('hex');
}

export class TuiLinkHost {
  readonly registry: LinkRegistry;
  readonly logger: LinkLogger;
  private server: LinkServer | null = null;
  private entry: LinkSessionEntry | null = null;
  private stopped = false;
  private notices: LinkHostNotice[] = [];
  /** Last known title/busy facts, fed by the TUI state hook. */
  private knownTitle: string | undefined;
  private knownBusy = false;
  /** Explicit name set via `/link name <n>`; wins over config and title. */
  private explicitName: string | null = null;
  /** Explicit inbound policy set via `/link inbound <p>`; wins over config. */
  private inboundOverride: InboundPolicy | null = null;
  /**
   * Consecutive Link-message-triggered turns for the bound session. The host
   * counts (it is the one that actually starts the turn); the server only
   * refuses while `isStopped()`.
   */
  private loopGuard = new LoopGuard(10);

  constructor(private readonly opts: TuiLinkHostOptions) {
    const root = path.join(opts.dataDir, 'v2', 'link');
    this.registry = new LinkRegistry(root);
    this.logger = new LinkLogger(path.join(root, 'messages.jsonl'));
  }

  get enabled(): boolean {
    return this.opts.linkConfig.enabled;
  }

  get sessionId(): string | null {
    return this.entry?.sessionId ?? null;
  }

  /** Drain inbound notices for UI display (at most 50 to stay cheap). */
  takeNotices(): LinkHostNotice[] {
    if (this.notices.length > 50) this.notices.splice(0, this.notices.length - 50);
    return this.notices.splice(0);
  }

  /**
   * Update known facts about the bound session (title from /rename, busy
   * state from the run). Only writes the registry entry when something
   * relevant actually changed.
   */
  noteState(sessionId: string, facts: { title?: string; busy?: boolean }): void {
    if (!this.entry || this.entry.sessionId !== sessionId) return;
    if (facts.title !== undefined) this.knownTitle = facts.title;
    if (facts.busy !== undefined) this.knownBusy = facts.busy;

    const name =
      this.explicitName ?? this.opts.linkConfig.name ?? this.knownTitle ?? this.entry.name;
    const others = this.registry
      .list()
      .filter((e) => e.sessionId !== sessionId)
      .map((e) => e.displayName);
    const displayName = disambiguateName(name, sessionId, others);
    const state = this.knownBusy ? 'busy' : 'idle';
    if (
      this.entry.name === name &&
      this.entry.displayName === displayName &&
      this.entry.state === state &&
      this.entry.gitBranch === this.opts.gitBranch
    ) {
      return; // nothing changed; do not churn the entry file
    }
    const merged: LinkSessionEntry = {
      ...this.entry,
      name,
      displayName,
      state,
      gitBranch: this.opts.gitBranch ?? null,
      model: this.opts.model ?? null,
      permissionMode: this.opts.permissionMode,
      permissionClass: this.opts.permissionClass ?? 'asks',
      updatedAt: Date.now(),
    };
    this.entry = merged;
    this.server?.setState(state);
    try {
      this.registry.updateLive(merged);
    } catch {
      // best effort
    }
  }

  /** User input (or any user action) resets the loop guard. */
  noteUserInput(): void {
    this.loopGuard.noteUserInput();
  }

  /**
   * Register the session and start its socket server. Re-binding the same id
   * is a refresh; binding a different id stops the previous server first.
   */
  async bindSession(sessionId: string): Promise<void> {
    if (!this.opts.linkConfig.enabled) return;
    if (this.stopped) return;
    if (this.entry?.sessionId === sessionId) return;
    if (this.server) {
      await this.stopServer();
      this.entry = null;
      // The guard counts per session; a new session starts uncounted.
      this.loopGuard = new LoopGuard(10);
    }

    const existing = this.registry.readEntry(sessionId);
    const name =
      this.explicitName ?? this.opts.linkConfig.name ?? this.knownTitle ?? generateLinkName();
    const others = this.registry
      .list()
      .filter((e) => e.sessionId !== sessionId)
      .map((e) => e.displayName);
    const displayName = disambiguateName(name, sessionId, others);
    const next: LinkSessionEntry = existing
      ? { ...existing, name, displayName, ...this.metaFields(sessionId) }
      : {
          version: 1,
          sessionId,
          kind: 'session',
          name,
          displayName,
          ...this.metaFields(sessionId),
          pid: process.pid,
          socketPath: this.registry.socketPath(sessionId),
          token: newToken(),
          updatedAt: Date.now(),
        };
    this.registry.writeEntry(next);
    this.entry = next;

    // First registration: let live peers know a new session joined, so
    // coordination can start from either side without the user telling
    // anyone to look. Best effort — on failure the peers still find out via
    // the <link-peers> block on their next turn.
    if (
      !existing &&
      this.opts.sendJoinNotices !== false &&
      this.opts.linkConfig.peerJoinNotice !== false
    ) {
      void this.sendJoinNotices(next);
    }

    this.server = new LinkServer({
      entry: () => this.currentEntry(),
      registry: this.registry,
      logger: this.logger,
      limits: {
        ...LINK_LIMITS_DEFAULTS,
        // `link.idleNoticeAfterMinutes` (default 12 h, max 24 h) bounds how
        // long a sender's one-shot idle notice stays pending.
        notifyTtlMs: resolveNotifyTtlMs(this.opts.linkConfig.idleNoticeAfterMinutes),
      },
      inbound: () => this.inboundOverride ?? this.opts.linkConfig.inbound,
      permissionClass: () => this.currentEntry().permissionClass,
      // The host counts the turns (deliver port); the server refuses while
      // the same guard is stopped.
      loopGuard: this.loopGuard,
      ports: {
        deliver: async (args) => {
          await this.opts.runtime.steer({
            sessionId,
            source: 'link',
            message: { content: args.envelope },
            producerId: 'link',
            idempotencyKey: `link-${randomBytes(6).toString('hex')}`,
          });
          this.notices.push({ kind: 'delivered', fromName: args.fromName, text: args.text });
          // Count the message-triggered turn; announce exactly once when the
          // guard trips so the session stops answering Link messages.
          const wasStopped = this.loopGuard.isStopped();
          this.loopGuard.noteMessageTriggeredTurn();
          if (!wasStopped && this.loopGuard.isStopped()) {
            this.notices.push({ kind: 'loop-stopped', turns: this.loopGuard.count });
          }
        },
        onHeld: (held) => {
          this.notices.push({
            kind: 'held',
            heldId: held.id,
            fromName: held.fromName,
            text: held.text,
          });
        },
        onLoopStopped: (turns) => {
          this.notices.push({ kind: 'loop-stopped', turns });
        },
        onEntryUpdate: (patch) => {
          if (this.entry) {
            const merged = { ...this.entry, ...patch };
            this.entry = merged;
            try {
              this.registry.writeEntry(merged);
            } catch {
              // best effort
            }
          }
        },
      },
    });
    await this.server.start();
  }

  private metaFields(sessionId: string) {
    return {
      cwd: this.opts.cwd ?? process.cwd(),
      gitBranch: this.opts.gitBranch ?? null,
      model: this.opts.model ?? null,
      permissionMode: this.opts.permissionMode,
      permissionClass: (this.opts.permissionClass ?? 'asks') as 'asks' | 'bypass',
      state: (this.knownBusy ? 'busy' : 'idle') as 'idle' | 'busy',
      updatedAt: Date.now(),
    };
  }

  /**
   * Tell every live peer that this session joined. One short message each;
   * the text explicitly caps the expected response so the loop guard stays
   * the safety net, not the normal path. Failures are fine by design.
   */
  private async sendJoinNotices(entry: LinkSessionEntry): Promise<void> {
    let peers: LinkSessionEntry[];
    try {
      peers = this.registry
        .list()
        .filter(
          (e) =>
            e.sessionId !== entry.sessionId && e.kind === 'session' && !this.registry.isStale(e),
        );
    } catch {
      return;
    }
    const text = buildPeerJoinNoticeText(entry);
    for (const peer of peers) {
      try {
        const result = await sendToSession({
          registry: this.registry,
          targetQuery: peer.sessionId,
          sender: entry,
          text,
          timeoutMs: 3000,
        });
        this.logger.append({
          kind: 'message',
          from: entry.sessionId,
          fromName: entry.displayName,
          to: peer.sessionId,
          toName: peer.displayName,
          outcome: result.outcome,
          text,
        });
      } catch {
        // best effort; the peer still sees the new session in its own block
      }
    }
  }

  private currentEntry(): LinkSessionEntry {
    if (!this.entry) {
      throw new Error('link host not bound to a session');
    }
    return this.entry;
  }

  /** List other live sessions, formatted for display. */
  listPeers(): string {
    const selfId = this.entry?.sessionId;
    const entries = this.registry
      .list()
      .filter((e) => e.sessionId !== selfId && !this.registry.isStale(e))
      .map((e) => ({
        sessionId: e.sessionId,
        displayName: e.displayName,
        state: e.state,
        cwd: e.cwd,
        gitBranch: e.gitBranch,
        kind: e.kind,
      }));
    return formatPeerList(entries);
  }

  /** Send a message to another session by name or id. */
  async send(targetQuery: string, text: string, notifyWhenIdle = false): Promise<SendResult> {
    if (!this.entry) {
      return { outcome: 'unreachable', reason: 'this session is not linked' };
    }
    return sendToSession({
      registry: this.registry,
      targetQuery,
      sender: this.entry,
      text,
      ...(notifyWhenIdle ? { notifyWhenIdle: true } : {}),
    });
  }

  listHeld(): HeldMessage[] {
    return this.server?.listHeld() ?? [];
  }

  /** Set or clear the explicit Link display name for this session. */
  rename(name: string | null): void {
    this.explicitName = name && name.trim() !== '' ? name.trim().slice(0, 64) : null;
    const id = this.sessionId;
    if (id) this.noteState(id, {});
  }

  /** Set or clear the explicit inbound policy for this session. */
  setInboundOverride(policy: InboundPolicy | null): void {
    this.inboundOverride = policy;
  }

  get inboundPolicy(): InboundPolicy | null {
    return this.inboundOverride ?? this.opts.linkConfig.inbound ?? null;
  }

  /** The last `count` redacted log rows, newest first. */
  tailLog(count: number): LinkLogRecord[] {
    return this.logger.tail(count);
  }

  decideHeld(id: string, approve: boolean): boolean {
    return this.server?.decideHeld(id, approve) ?? false;
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) {
      await server.stop('exited').catch(() => undefined);
    }
  }

  /** Stop serving and drop the registry entry (session ended). */
  async unbindSession(): Promise<void> {
    this.stopped = true;
    const id = this.entry?.sessionId;
    await this.stopServer();
    if (id) {
      try {
        this.registry.removeEntry(id);
      } catch {
        // best effort
      }
    }
    this.entry = null;
  }
}
