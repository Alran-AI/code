/**
 * Peer-awareness helpers for spontaneous coordination.
 *
 * Two things let sessions coordinate without the user saying "find the other
 * session":
 *   1. Every Link-enabled session sees the live peer list in its per-turn
 *      system reminder (`snapshotPeers` feeds that block).
 *   2. A newly registered interactive session sends each existing peer a
 *      one-shot join notice (`buildPeerJoinNoticeText`), so existing
 *      sessions learn about the newcomer on their next turn.
 */

import { shortSessionId } from './names.js';
import type { LinkSessionEntry } from './types.js';

/** Snapshot of a live peer session for model-visible context. */
export interface LinkPeerSnapshot {
  /** Registry display name (disambiguated when names collide). */
  name: string;
  /** Last 4 alphanumerics of the session id — also usable with link_send. */
  shortId: string;
  state: 'idle' | 'busy';
  cwd: string;
  gitBranch: string | null;
}

/**
 * Live peer sessions for `selfSessionId`: registry entries that are of
 * session kind, not stale, and not the self. CLI senders (`alran send`) are
 * transient and are not presented as peers.
 */
export function snapshotPeers(
  entries: readonly LinkSessionEntry[],
  selfSessionId: string,
  isStale: (entry: LinkSessionEntry) => boolean,
): LinkPeerSnapshot[] {
  return entries
    .filter((e) => e.sessionId !== selfSessionId && e.kind === 'session' && !isStale(e))
    .map((e) => ({
      name: e.displayName,
      shortId: shortSessionId(e.sessionId),
      state: e.state,
      cwd: e.cwd,
      gitBranch: e.gitBranch,
    }));
}

/**
 * One-shot notice sent to every existing peer when a new interactive session
 * registers. Plain informational content: the receiving model decides whether
 * to act, and replying is explicitly discouraged so the join event does not
 * become a ping-pong (the loop guard bounds any reply loop regardless).
 */
export function buildPeerJoinNoticeText(entry: LinkSessionEntry): string {
  const branch = entry.gitBranch ? `, git branch "${entry.gitBranch}"` : '';
  return (
    `A new peer session "${entry.displayName}" has started on this machine ` +
    `(working directory: ${entry.cwd}${branch}). ` +
    'No reply is needed unless you want to coordinate with it; if you do, ' +
    'keep your first message to one short line.'
  );
}
