import { errorMessage, openControlConnection } from '../daemon/client.js';
import { sessionHostSocketPath } from '../daemon/paths.js';
import { readSessionHostState } from '../daemon/registry.js';
import type { SessionHostSessionInfo } from '../daemon/protocol.js';

/**
 * `alran sessions` — list background sessions and stop one of them.
 */

export interface SessionsCommandIo {
  readonly out: (message: string) => void;
  readonly err?: (message: string) => void;
}

/** CLI request contract for `alran sessions ...` (implemented by `main.ts`). */
export interface TuiSessionsCliRequest {
  readonly action: 'list' | 'stop';
  readonly json?: boolean;
  readonly sessionId?: string;
  readonly force?: boolean;
}

export interface RunSessionsListOptions {
  readonly dataDir: string;
  readonly json: boolean;
  readonly io: SessionsCommandIo;
}

export async function runSessionsListCommand(options: RunSessionsListOptions): Promise<number> {
  const { out } = options.io;
  const socketPath = sessionHostSocketPath(options.dataDir);
  let sessions: readonly SessionHostSessionInfo[] | undefined;
  let live = true;
  try {
    const client = await openControlConnection({ socketPath, timeoutMs: 2_000 });
    try {
      const reply = await client.request('list');
      if (reply.ok && reply.sessions) sessions = reply.sessions;
    } finally {
      client.close();
    }
  } catch {
    const state = readSessionHostState(options.dataDir);
    sessions = state?.sessions;
    live = false;
  }
  if (!sessions) {
    out(live ? 'No sessions.' : 'Session host: not running, no recorded sessions.');
    return 0;
  }
  if (options.json) {
    out(JSON.stringify({ live, sessions }, null, 2));
    return 0;
  }
  if (!live) out('Session host: not running. Last recorded sessions:');
  if (sessions.length === 0) {
    out('No sessions.');
    return 0;
  }
  for (const session of sessions) {
    const bits = [
      session.id,
      session.status === 'running' ? 'running' : 'stopped',
      session.label,
      session.workspaceDir,
      session.clients > 0 ? `${session.clients} client(s)` : undefined,
      session.startedAt ? `started ${new Date(session.startedAt).toISOString()}` : undefined,
      session.stoppedAt ? `stopped ${new Date(session.stoppedAt).toISOString()}` : undefined,
    ].filter(Boolean);
    out(`  ${bits.join(' · ')}`);
  }
  return 0;
}

export async function runSessionsStopCommand(options: {
  readonly dataDir: string;
  readonly sessionId: string;
  readonly force: boolean;
  readonly io: SessionsCommandIo;
}): Promise<number> {
  const { out, err } = options.io;
  const fail = err ?? out;
  const socketPath = sessionHostSocketPath(options.dataDir);
  let client: Awaited<ReturnType<typeof openControlConnection>>;
  try {
    client = await openControlConnection({ socketPath, timeoutMs: 2_000 });
  } catch {
    fail('Session host is not running; nothing to stop.');
    return 1;
  }
  try {
    const reply = await client.request('stop', {
      sessionId: options.sessionId,
      force: options.force,
    });
    if (!reply.ok) {
      fail(reply.error ?? 'stop failed');
      return 1;
    }
    out(`Session ${options.sessionId} is stopping.`);
    return 0;
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  } finally {
    client.close();
  }
}

/**
 * Pick the session to attach to when `alran attach` is called without an id:
 * the single running session, or a numbered interactive choice.
 */
export async function resolveAttachTarget(options: {
  readonly dataDir: string;
  readonly io: Pick<SessionsCommandIo, 'out'> & {
    readonly ask?: (prompt: string) => Promise<string | undefined>;
  };
}): Promise<string | undefined> {
  const socketPath = sessionHostSocketPath(options.dataDir);
  let sessions: readonly SessionHostSessionInfo[] = [];
  try {
    const client = await openControlConnection({ socketPath, timeoutMs: 2_000 });
    try {
      const reply = await client.request('list');
      if (reply.ok && reply.sessions) sessions = reply.sessions;
    } finally {
      client.close();
    }
  } catch {
    options.io.out('Session host is not running; start Alran interactively first.');
    return undefined;
  }
  const running = sessions.filter((session) => session.status === 'running');
  if (running.length === 0) {
    options.io.out('No running background sessions.');
    return undefined;
  }
  if (running.length === 1) return running[0].id;
  const lines = running.map((session, index) => {
    const label = session.label ?? session.id;
    const workspace = session.workspaceDir ?? '';
    return `  ${index + 1}. ${session.id} — ${label} ${workspace ? `(${workspace})` : ''}`;
  });
  options.io.out('Running background sessions:');
  for (const line of lines) options.io.out(line);
  if (!options.io.ask) {
    options.io.out('Pass a session id to `alran attach`.');
    return undefined;
  }
  const answer = (await options.io.ask('Which session to attach to? [1] '))?.trim();
  if (!answer || answer === '1') return running[0].id;
  const index = Number.parseInt(answer, 10);
  if (Number.isInteger(index) && index >= 1 && index <= running.length) return running[index - 1].id;
  const byId = running.find((session) => session.id === answer);
  return byId?.id;
}
