import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { SessionHostSessionInfo, SessionHostState } from './protocol.js';
import { sessionHostStatePath } from './paths.js';

/**
 * In-memory registry of host sessions with a best-effort JSON state file.
 *
 * The state file serves two masters: `alran sessions` can list recently stopped
 * sessions even while the host is down, and clients use `pid` plus the heartbeat
 * timestamp to decide whether a recorded daemon is still alive.
 */

export interface HostSessionRecord extends SessionHostSessionInfo {
  /** Session id of the PTY process group leader (the session process itself). */
  readonly processPid?: number;
  /** Original spawn arguments of the session process. */
  readonly args: readonly string[];
  readonly cwd: string;
}

const STOPPED_RETENTION = 50;

export interface SessionHostRegistryOptions {
  readonly dataDir: string;
  readonly nowMs?: () => number;
  readonly logger?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

export class SessionHostRegistry {
  private readonly dataDir: string;
  private readonly nowMs: () => number;
  private readonly logger: SessionHostRegistryOptions['logger'];
  private readonly sessions = new Map<string, HostSessionRecord>();
  /** Stopped sessions kept for listing, most recent first. */
  private readonly stopped: HostSessionRecord[] = [];
  private heartbeatAt: number;

  constructor(options: SessionHostRegistryOptions) {
    this.dataDir = options.dataDir;
    this.nowMs = options.nowMs ?? Date.now;
    this.logger = options.logger;
    this.heartbeatAt = this.nowMs();
  }

  createSession(input: {
    readonly args: readonly string[];
    readonly cwd: string;
    readonly label?: string;
  }): HostSessionRecord {
    const id = randomBytes(4).toString('hex');
    const record: HostSessionRecord = {
      id,
      status: 'running',
      clients: 0,
      startedAt: this.nowMs(),
      args: [...input.args],
      cwd: input.cwd,
      workspaceDir: input.cwd,
      ...(input.label ? { label: input.label } : {}),
    };
    this.sessions.set(id, record);
    return record;
  }

  get(id: string): HostSessionRecord | undefined {
    return this.sessions.get(id) ?? this.stopped.find((record) => record.id === id);
  }

  runningSessions(): readonly HostSessionRecord[] {
    return [...this.sessions.values()];
  }

  listSessions(): readonly SessionHostSessionInfo[] {
    const running = this.runningSessions().map((session) => this.project(session));
    const stopped = this.stopped.map((session) => this.project(session));
    return [...running, ...stopped];
  }

  nextStoppedOnlyList(): readonly SessionHostSessionInfo[] {
    return this.stopped.map((session) => this.project(session));
  }

  setPid(id: string, pid: number): void {
    this.withRunning(id, (session) => {
      (session as { processPid?: number }).processPid = pid;
    });
  }

  setLabel(id: string, label: string): void {
    this.withRunning(id, (session) => {
      (session as { label?: string }).label = label.slice(0, 120);
    });
  }

  setClients(id: string, clients: number): void {
    this.withRunning(id, (session) => {
      (session as { clients: number }).clients = Math.max(0, clients);
    });
  }

  stopSession(id: string, exitCode: number | null): HostSessionRecord | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    this.sessions.delete(id);
    const stopped: HostSessionRecord = {
      ...session,
      status: 'stopped',
      clients: 0,
      stoppedAt: this.nowMs(),
      exitCode,
    };
    this.stopped.unshift(stopped);
    if (this.stopped.length > STOPPED_RETENTION) this.stopped.length = STOPPED_RETENTION;
    return stopped;
  }

  pruneStoppedKeep(): void {
    if (this.stopped.length > STOPPED_RETENTION) this.stopped.length = STOPPED_RETENTION;
  }

  touchHeartbeat(): void {
    this.heartbeatAt = this.nowMs();
  }

  state(daemon: {
    readonly pid: number;
    readonly version: string;
    readonly startedAt: number;
    readonly socketPath: string;
    readonly platform: string;
  }): SessionHostState {
    return {
      pid: daemon.pid,
      version: daemon.version,
      startedAt: daemon.startedAt,
      socketPath: daemon.socketPath,
      platform: daemon.platform,
      heartbeatAt: this.heartbeatAt,
      sessions: this.listSessions(),
    };
  }

  /** Atomically rewrite the state file; diagnostics only, never throws. */
  persistBestEffort(daemon: {
    readonly pid: number;
    readonly version: string;
    readonly startedAt: number;
    readonly socketPath: string;
    readonly platform: string;
  }): void {
    try {
      const statePath = sessionHostStatePath(this.dataDir);
      mkdirSync(dirname(statePath), { recursive: true });
      const tmpPath = `${statePath}.tmp-${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(this.state(daemon), null, 2), 'utf8');
      renameSync(tmpPath, statePath);
    } catch (error) {
      this.logger?.warn({ error, op: 'persist-state' }, 'session host state persist failed');
    }
  }

  private withRunning(id: string, mutate: (session: HostSessionRecord) => void): void {
    const session = this.sessions.get(id);
    if (!session) return;
    mutate(session);
  }

  private project(session: HostSessionRecord): SessionHostSessionInfo {
    return {
      id: session.id,
      status: session.status,
      clients: session.clients,
      ...(session.label ? { label: session.label } : {}),
      ...(session.workspaceDir ? { workspaceDir: session.workspaceDir } : {}),
      ...(session.processPid ? { pid: session.processPid } : {}),
      ...(session.startedAt ? { startedAt: session.startedAt } : {}),
      ...(session.stoppedAt ? { stoppedAt: session.stoppedAt } : {}),
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    };
  }
}

/** Read and validate the recorded state of a previously running daemon. */
export function readSessionHostState(dataDir: string): SessionHostState | undefined {
  const statePath = sessionHostStatePath(dataDir);
  if (!existsSync(statePath)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const state = raw as Record<string, unknown>;
  if (typeof state.pid !== 'number' || typeof state.version !== 'string') return undefined;
  if (typeof state.socketPath !== 'string') return undefined;
  return {
    pid: state.pid,
    version: state.version,
    startedAt: typeof state.startedAt === 'number' ? state.startedAt : 0,
    socketPath: state.socketPath,
    platform: typeof state.platform === 'string' ? state.platform : '',
    heartbeatAt: typeof state.heartbeatAt === 'number' ? state.heartbeatAt : 0,
    sessions: Array.isArray(state.sessions)
      ? (state.sessions as readonly SessionHostSessionInfo[])
      : [],
  };
}
