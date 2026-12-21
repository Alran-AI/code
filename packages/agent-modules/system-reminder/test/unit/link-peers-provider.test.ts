import { beforeEach, describe, expect, it } from 'vitest';

import {
  _resetLinkPeersStateForTests,
  buildLinkPeersBlock,
  linkPeersProvider,
  type LinkPeerInfo,
  type SystemReminderInput,
} from '@alran/system-reminder';

const peer: LinkPeerInfo = {
  name: 'backend',
  shortId: 'abcd',
  state: 'idle',
  cwd: '/proj',
  gitBranch: 'feat/api',
};

function input(overrides: Partial<SystemReminderInput> = {}): SystemReminderInput {
  return {
    env: {
      sessionId: 'sess-self',
      scene: 'local',
    } as SystemReminderInput['env'],
    turnCount: 1,
    ...overrides,
  };
}

beforeEach(() => {
  _resetLinkPeersStateForTests();
});

describe('linkPeersProvider', () => {
  it('stays silent without link peers (cloud/daemon/off paths)', () => {
    expect(linkPeersProvider(input({ linkPeers: undefined }))).toBeUndefined();
    expect(linkPeersProvider(input({ linkPeers: [] }))).toBeUndefined();
  });

  it('injects the block on turn 1 for a linked session', () => {
    const block = linkPeersProvider(input({ linkPeers: [peer] }));
    expect(block).toBe(buildLinkPeersBlock([peer]));
    expect(block).toContain('<link-peers>');
    expect(block).toContain('backend (abcd)');
    expect(block).toContain('/proj');
    expect(block).toContain('feat/api');
  });

  it('does not re-inject while the membership is unchanged', () => {
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 1 }))).toBeDefined();
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 2 }))).toBeUndefined();
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 3 }))).toBeUndefined();
  });

  it('re-injects when a peer joins or leaves', () => {
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 1 }))).toBeDefined();
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 2 }))).toBeUndefined();

    const newcomer: LinkPeerInfo = { name: 'frontend', shortId: 'ef01', state: 'idle', cwd: '/proj' };
    expect(linkPeersProvider(input({ linkPeers: [peer, newcomer], turnCount: 3 }))).toBeDefined();

    // Leaving again is a membership change too.
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 4 }))).toBeDefined();
  });

  it('does not re-inject for idle/busy flapping (state is not membership)', () => {
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 1 }))).toBeDefined();
    const busy: LinkPeerInfo = { ...peer, state: 'busy' };
    expect(linkPeersProvider(input({ linkPeers: [busy], turnCount: 2 }))).toBeUndefined();
    expect(linkPeersProvider(input({ linkPeers: [peer], turnCount: 3 }))).toBeUndefined();
  });

  it('keys state per session, so other sessions are unaffected', () => {
    const a: LinkPeerInfo = { name: 'a', shortId: 'aaaa', state: 'idle', cwd: '/a' };
    const b: LinkPeerInfo = { name: 'b', shortId: 'bbbb', state: 'idle', cwd: '/b' };
    expect(
      linkPeersProvider(input({ env: { sessionId: 'sess-1', scene: 'local' } as never, linkPeers: [a] })),
    ).toBeDefined();
    // Session 2 gets its own turn-1 injection with its own peer list.
    expect(
      linkPeersProvider(input({ env: { sessionId: 'sess-2', scene: 'local' } as never, linkPeers: [b], turnCount: 2 })),
    ).toBeDefined();
  });
});

describe('buildLinkPeersBlock', () => {
  it('marks the content as context and points to the tools', () => {
    const block = buildLinkPeersBlock([peer]);
    expect(block).toMatch(/<link-peers>/u);
    expect(block).toMatch(/link_list|link_send/u);
    expect(block).toMatch(/proactively/u);
  });
});
