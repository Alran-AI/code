import { describe, expect, it } from 'vitest';

import { buildPeerJoinNoticeText, snapshotPeers } from '../../src/peers.js';
import type { LinkSessionEntry } from '../../src/types.js';

function entry(overrides: Partial<LinkSessionEntry> = {}): LinkSessionEntry {
  return {
    version: 1,
    sessionId: 'sess-abcdef123456',
    kind: 'session',
    name: 'peer',
    displayName: 'peer',
    cwd: '/w',
    gitBranch: null,
    model: null,
    permissionMode: 'smart',
    permissionClass: 'asks',
    state: 'idle',
    pid: 1234,
    socketPath: '/tmp/peer.sock',
    token: 'token123',
    updatedAt: 1000,
    ...overrides,
  };
}

describe('snapshotPeers', () => {
  it('returns live session-kind peers excluding the self', () => {
    const self = entry({ sessionId: 'self-1111aaaa' });
    const other = entry({ sessionId: 'sess-bbbbccccdddd', displayName: 'backend' });
    const snapshots = snapshotPeers([self, other], self.sessionId, () => false);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      name: 'backend',
      state: 'idle',
      cwd: '/w',
      gitBranch: null,
    });
    expect(snapshots[0].shortId).toBe('dddd');
  });

  it('drops cli-kind senders, they are transient and not peers', () => {
    const self = entry({ sessionId: 'self-1111aaaa' });
    const cli = entry({ sessionId: 'cli-42', kind: 'cli', displayName: 'send-42' });
    expect(snapshotPeers([self, cli], self.sessionId, () => false)).toHaveLength(0);
  });

  it('drops stale entries via the provided predicate', () => {
    const self = entry({ sessionId: 'self-1111aaaa' });
    const dead = entry({ sessionId: 'sess-deadbeefdead', pid: 99999 });
    const alive = entry({ sessionId: 'sess-alivealiveal' });
    const snapshots = snapshotPeers(
      [self, dead, alive],
      self.sessionId,
      (e) => e.pid === 99999,
    );
    expect(snapshots.map((s) => s.name)).toEqual(['peer']);
  });

  it('keeps gitBranch and state in the snapshot', () => {
    const self = entry({ sessionId: 'self-1111aaaa' });
    const peer = entry({
      sessionId: 'sess-branchybranch',
      gitBranch: 'feat/x',
      state: 'busy',
    });
    const snapshots = snapshotPeers([self, peer], self.sessionId, () => false);
    expect(snapshots[0].gitBranch).toBe('feat/x');
    expect(snapshots[0].state).toBe('busy');
  });

  it('returns an empty list when there are no peers', () => {
    const self = entry({ sessionId: 'self-1111aaaa' });
    expect(snapshotPeers([self], self.sessionId, () => false)).toEqual([]);
  });
});

describe('buildPeerJoinNoticeText', () => {
  it('names the session and its working directory', () => {
    const text = buildPeerJoinNoticeText(entry({ displayName: 'frontend' }));
    expect(text).toContain('"frontend"');
    expect(text).toContain('/w');
    expect(text).toMatch(/new peer session/u);
  });

  it('mentions the git branch when set', () => {
    const text = buildPeerJoinNoticeText(entry({ gitBranch: 'feat/api' }));
    expect(text).toContain('git branch "feat/api"');
  });

  it('discourages a reply to keep the join event from ping-ponging', () => {
    const text = buildPeerJoinNoticeText(entry({}));
    expect(text).toMatch(/No reply is needed/u);
  });
});
