import {
  openControlConnection,
  type SessionHostControlClient,
} from '../../../daemon/client.js';
import { isHostedSessionEnvironment } from '../../../daemon/background-feature.js';
import {
  ALRAN_BG_DAEMON_SOCKET_ENV,
  ALRAN_BG_SESSION_ID_ENV,
} from '../../../daemon/paths.js';
import type { SessionHostSessionInfo } from '../../../daemon/protocol.js';

/**
 * `/bg` — list and switch the background Sessions that are hosted by the local
 * session host. The command is only available inside a hosted Session, because
 * switching rebinds the relay between the host's PTY sessions and the hosted
 * terminal is exactly the relay connection.
 *
 * Syntax:
 *   /bg                 list all Sessions, marking the current one
 *   /bg list            same as above
 *   /bg switch <id>     view another background Session in this terminal;
 *                       the current one keeps running in the background
 */

export interface TuiBackgroundCommandOptions {
  readonly append: (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;
  readonly environment?: NodeJS.ProcessEnv;
  /** Injectable for tests; defaults to the real control client. */
  readonly openControl?: typeof openControlConnection;
}

/** True when this terminal runs inside a host-managed background Session. */
export function isBackgroundHosted(environment: NodeJS.ProcessEnv = process.env): boolean {
  return isHostedSessionEnvironment(environment);
}

export function hostedBackgroundSessionId(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = environment[ALRAN_BG_SESSION_ID_ENV]?.trim();
  return value || undefined;
}

export function hostedBackgroundSocketPath(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = environment[ALRAN_BG_DAEMON_SOCKET_ENV]?.trim();
  return value || undefined;
}

function formatSessionLine(session: SessionHostSessionInfo, currentSessionId?: string): string {
  const marker = session.id === currentSessionId ? '●' : ' ';
  const label = session.label?.trim() || session.id.slice(0, 8);
  const state =
    session.status === 'running'
      ? session.pid
        ? `running · pid ${session.pid}`
        : 'running'
      : `exited${session.exitCode !== undefined && session.exitCode !== null ? ` (${session.exitCode})` : ''}`;
  const clients = session.clients > 0 ? ` · ${session.clients} attached` : '';
  const target = session.workspaceDir ? ` — ${session.workspaceDir}` : '';
  return `${marker} ${label}  [${state}]${target}${clients}`;
}

export function formatBackgroundSessionList(
  sessions: readonly SessionHostSessionInfo[],
  currentSessionId?: string,
): string {
  if (sessions.length === 0) return 'No background sessions yet.';
  const lines = sessions.map((session) => formatSessionLine(session, currentSessionId));
  lines.push('');
  lines.push('Switch with /bg switch <session-id>; this Session keeps running while you are away.');
  return lines.join('\n');
}

export async function runTuiBackgroundCommand(
  args: string,
  options: TuiBackgroundCommandOptions,
): Promise<'consumed' | 'retained'> {
  const environment = options.environment ?? process.env;
  if (!isHostedSessionEnvironment(environment)) {
    options.append(
      'Background session switching is only available inside a hosted Session.',
      'warning',
    );
    return 'consumed';
  }
  const socketPath = hostedBackgroundSocketPath(environment);
  if (!socketPath) {
    options.append('The background session host is not reachable from this Session.', 'warning');
    return 'consumed';
  }
  const currentSessionId = hostedBackgroundSessionId(environment);
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const action = (parts[0] ?? 'list').toLocaleLowerCase();
  const openControl = options.openControl ?? openControlConnection;

  let client: SessionHostControlClient;
  try {
    client = await openControl({ socketPath, timeoutMs: 3_000 });
  } catch (error) {
    options.append(
      `Could not reach the background session host: ${error instanceof Error ? error.message : String(error)}`,
      'warning',
    );
    return 'consumed';
  }

  try {
    if (action === 'list') {
      const reply = await client.request('list');
      if (!reply.ok || !reply.sessions) {
        options.append(`Could not list background sessions: ${reply.error ?? 'unknown error'}`, 'warning');
        return 'consumed';
      }
      options.append(formatBackgroundSessionList(reply.sessions, currentSessionId));
      return 'consumed';
    }
    if (action === 'switch') {
      const target = parts[1];
      if (!target) {
        options.append('Usage: /bg switch <session-id>', 'warning');
        return 'retained';
      }
      if (!currentSessionId) {
        options.append(
          'This Session is not registered with the background session host; cannot switch.',
          'warning',
        );
        return 'consumed';
      }
      if (target === currentSessionId) {
        options.append('You are already attached to that Session.');
        return 'consumed';
      }
      const reply = await client.request('switch', {
        fromSessionId: currentSessionId,
        sessionId: target,
      });
      if (!reply.ok) {
        options.append(`Could not switch background session: ${reply.error ?? 'unknown error'}`, 'warning');
        return 'consumed';
      }
      // After the rebind this Session's PTY is detached from the terminal; the
      // note below is only visible again if the user switches back.
      options.append(
        `Switched to ${target}. This Session keeps running in the background.`,
      );
      return 'consumed';
    }
    options.append('Usage: /bg [list | switch <session-id>]', 'warning');
    return 'retained';
  } finally {
    client.close();
  }
}
