import {
  daemonSpawnCommand,
  ensureSessionHost,
  errorMessage,
  openControlConnection,
  type SessionHostControlReply,
} from '../daemon/client.js';
import { sessionHostSocketPath } from '../daemon/paths.js';
import { isRecordedDaemonAlive } from '../daemon/server.js';
import { readSessionHostState } from '../daemon/registry.js';
import type { SessionHostSessionInfo } from '../daemon/protocol.js';

/**
 * `alran daemon status|start|stop` — operator controls for the background
 * session host.
 */

export interface DaemonCommandIo {
  readonly out: (message: string) => void;
  readonly err?: (message: string) => void;
}

/** CLI request contract for `alran daemon ...` (implemented by `main.ts`). */
export interface TuiDaemonCliRequest {
  readonly action: 'status' | 'start' | 'stop' | 'internal';
  readonly force?: boolean;
}

export interface RunDaemonCommandDependencies {
  readonly dataDir: string;
  readonly version: string;
  readonly io: DaemonCommandIo;
  readonly socketPath?: string;
  readonly spawnCommand?: { readonly execPath: string; readonly cliEntry: string };
}

function formatSessions(sessions: readonly SessionHostSessionInfo[]): string {
  if (sessions.length === 0) return 'No sessions.';
  const lines = sessions.map((session) => {
    const when =
      session.status === 'running' && session.startedAt
        ? `started ${new Date(session.startedAt).toISOString()}`
        : session.stoppedAt
          ? `stopped ${new Date(session.stoppedAt).toISOString()}`
          : '';
    const bits = [
      session.status === 'running' ? 'running' : 'stopped',
      session.label ?? session.id,
      session.id,
      session.workspaceDir,
      session.clients > 0 ? `${session.clients} client(s)` : undefined,
      when,
    ].filter(Boolean);
    return `  ${bits.join(' · ')}`;
  });
  return `Sessions:\n${lines.join('\n')}`;
}

async function connectControl(options: RunDaemonCommandDependencies): Promise<SessionHostControlReply> {
  const socketPath = options.socketPath ?? sessionHostSocketPath(options.dataDir);
  const client = await openControlConnection({ socketPath, timeoutMs: 2_000 });
  try {
    return await client.request('status');
  } finally {
    client.close();
  }
}

export async function runDaemonStatusCommand(options: RunDaemonCommandDependencies): Promise<number> {
  const { out, err } = options.io;
  const fail = err ?? out;
  let reply: SessionHostControlReply;
  try {
    reply = await connectControl(options);
  } catch {
    const state = readSessionHostState(options.dataDir);
    if (state && isRecordedDaemonAlive(options.dataDir)) {
      fail('The session host is running but did not answer in time.');
      return 1;
    }
    out('Session host: not running.');
    if (state) {
      out(`Last known host: pid ${state.pid}, v${state.version}, started ${new Date(state.startedAt).toISOString()}`);
      out(formatSessions(state.sessions));
    }
    return 0;
  }
  const daemon = reply.daemon;
  if (!daemon) {
    fail('Unexpected session host reply (no daemon info).');
    return 1;
  }
  out(`Session host: running (pid ${daemon.pid}, v${daemon.version}, started ${new Date(daemon.startedAt).toISOString()})`);
  out(formatSessions(reply.sessions ?? []));
  return 0;
}

export async function runDaemonStartCommand(options: RunDaemonCommandDependencies): Promise<number> {
  const { out, err } = options.io;
  const fail = err ?? out;
  try {
    await ensureSessionHost({
      dataDir: options.dataDir,
      version: options.version,
      spawnCommand: options.spawnCommand ?? daemonSpawnCommand(),
    });
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  }
  const status = await runDaemonStatusCommand(options);
  void status;
  out('Session host is running.');
  return 0;
}

export async function runDaemonStopCommand(options: {
  readonly dataDir: string;
  readonly force: boolean;
  readonly io: DaemonCommandIo;
  readonly socketPath?: string;
}): Promise<number> {
  const { out, err } = options.io;
  const fail = err ?? out;
  const socketPath = options.socketPath ?? sessionHostSocketPath(options.dataDir);
  let client: Awaited<ReturnType<typeof openControlConnection>>;
  try {
    client = await openControlConnection({ socketPath, timeoutMs: 2_000 });
  } catch {
    out('Session host: not running.');
    return 0;
  }
  try {
    const reply = await client.request('shutdown', { force: options.force });
    if (!reply.ok) {
      fail(reply.error ?? 'shutdown rejected');
      return 1;
    }
    out('Session host is stopping. Running sessions are being terminated.');
    return 0;
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  } finally {
    client.close();
  }
}
