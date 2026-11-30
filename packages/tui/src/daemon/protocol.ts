/**
 * Wire protocol between Alran session clients (the interactive relay, `alran attach`,
 * `alran sessions`, the TUI control link) and the background session host daemon.
 *
 * Every socket connection opens with a single JSON header line. The header selects the
 * connection kind:
 *
 * - `{ op: 'hello', ... }` starts a control connection (JSON lines in both directions).
 * - `{ op: 'attach', ... }` starts a relay connection: one JSON acknowledgement line,
 *   then raw PTY bytes in both directions until the session or the client goes away.
 *
 * Control requests carry a monotonic `id` per connection and are answered with the
 * same `id`, so a single control connection can pipeline independent requests.
 */

export const SESSION_HOST_PROTOCOL_VERSION = 1;

export const SESSION_HOST_CONTROL_OPS = [
  'hello',
  'status',
  'list',
  'stop',
  'label',
  'resize',
  'switch',
  'detach',
  'shutdown',
  'ping',
] as const;

export type SessionHostControlOp = (typeof SESSION_HOST_CONTROL_OPS)[number];

export type SessionHostStatus = 'running' | 'stopped';

export interface SessionHostSessionInfo {
  readonly id: string;
  readonly label?: string;
  readonly status: SessionHostStatus;
  readonly workspaceDir?: string;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly stoppedAt?: number;
  readonly exitCode?: number | null;
  readonly clients: number;
}

export interface SessionHostDaemonInfo {
  readonly version: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly platform: string;
}

export interface SessionHostState {
  readonly pid: number;
  readonly version: string;
  readonly startedAt: number;
  readonly socketPath: string;
  readonly platform: string;
  readonly heartbeatAt: number;
  readonly sessions: readonly SessionHostSessionInfo[];
}

export type SessionHostAttachHeader = {
  readonly op: 'attach';
  /** Stable per-client identifier so the relay and control connections can be paired. */
  readonly clientId: string;
  /** Attach to an existing session instead of creating one. */
  readonly sessionId?: string;
  readonly create?: {
    readonly cwd?: string;
    readonly args: readonly string[];
    readonly label?: string;
  };
  readonly cols: number;
  readonly rows: number;
  readonly term?: string;
};

export type SessionHostHeader =
  | { readonly op: 'hello'; readonly clientId?: string }
  | SessionHostAttachHeader;

export type SessionHostControlRequest =
  | { readonly id: number; readonly op: 'hello'; readonly clientId?: string }
  | { readonly id: number; readonly op: 'status' }
  | { readonly id: number; readonly op: 'list' }
  | { readonly id: number; readonly op: 'stop'; readonly sessionId: string; readonly force?: boolean }
  | { readonly id: number; readonly op: 'label'; readonly sessionId: string; readonly label: string }
  | {
      readonly id: number;
      readonly op: 'resize';
      readonly clientId: string;
      readonly cols: number;
      readonly rows: number;
    }
  | {
      readonly id: number;
      readonly op: 'switch';
      readonly clientId?: string;
      /** Switch the relay attached to this session (used by the hosted TUI). */
      readonly fromSessionId?: string;
      readonly sessionId: string;
    }
  | { readonly id: number; readonly op: 'detach'; readonly clientId: string }
  | { readonly id: number; readonly op: 'shutdown'; readonly force?: boolean }
  | { readonly id: number; readonly op: 'ping' };

export type SessionHostControlReply =
  | { readonly id: number; readonly ok: true }
  | (
      | { readonly id: number; readonly op: 'hello' }
      | { readonly id: number; readonly op: 'status' }
      | { readonly id: number; readonly op: 'list' }
      | { readonly id: number; readonly op: 'stop' }
      | { readonly id: number; readonly op: 'label' }
      | { readonly id: number; readonly op: 'resize' }
      | { readonly id: number; readonly op: 'switch' }
      | { readonly id: number; readonly op: 'detach' }
      | { readonly id: number; readonly op: 'shutdown' }
      | { readonly id: number; readonly op: 'ping' }
    ) & {
      readonly ok: boolean;
      readonly error?: string;
      readonly daemon?: SessionHostDaemonInfo;
      readonly state?: SessionHostState;
      readonly sessions?: readonly SessionHostSessionInfo[];
      readonly sessionId?: string;
      readonly label?: string;
    };

export type SessionHostAttachReply =
  | { readonly ok: true; readonly sessionId: string; readonly label?: string }
  | { readonly ok: false; readonly error: string };

export function encodeSessionHostLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export function parseSessionHostHeaderLine(
  line: string,
): SessionHostHeader | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const header = raw as Record<string, unknown>;
  if (header.op === 'hello') {
    return {
      op: 'hello',
      ...(typeof header.clientId === 'string' && header.clientId.trim()
        ? { clientId: header.clientId }
        : {}),
    };
  }
  if (header.op === 'attach') {
    if (typeof header.clientId !== 'string' || !header.clientId.trim()) return undefined;
    if (typeof header.cols !== 'number' || typeof header.rows !== 'number') return undefined;
    let attach: SessionHostAttachHeader = {
      op: 'attach',
      clientId: header.clientId,
      cols: Math.max(1, Math.floor(header.cols)),
      rows: Math.max(1, Math.floor(header.rows)),
    };
    if (typeof header.sessionId === 'string' && header.sessionId.trim()) {
      attach = { ...attach, sessionId: header.sessionId.trim() };
    }
    if (typeof header.term === 'string' && header.term.trim()) {
      attach = { ...attach, term: header.term };
    }
    if (typeof header.create === 'object' && header.create !== null) {
      const create = header.create as Record<string, unknown>;
      if (!Array.isArray(create.args) || create.args.some((arg) => typeof arg !== 'string')) {
        return undefined;
      }
      let createSpec: NonNullable<SessionHostAttachHeader['create']> = {
        args: [...create.args],
      };
      if (typeof create.cwd === 'string' && create.cwd.trim()) {
        createSpec = { ...createSpec, cwd: create.cwd };
      }
      if (typeof create.label === 'string' && create.label.trim()) {
        createSpec = { ...createSpec, label: create.label };
      }
      attach = { ...attach, create: createSpec };
    }
    return attach;
  }
  return undefined;
}
