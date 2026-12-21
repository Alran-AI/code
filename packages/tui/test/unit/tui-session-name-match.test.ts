import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  findSessionByNameForMatch,
  normalizeSessionNameForMatch,
  sessionNamesEqualForMatch,
} from '../../src/tui/rendering/terminal-text.js';
import { TuiSessionManager } from '../../src/tui/features/session/manager.js';
import { TuiSessionFlow } from '../../src/tui/controller/session-flow.js';
import type { TuiSession } from '../../src/runtime/port.js';

const NOW = new Date('2026-07-26T05:00:00.000Z').getTime();
const ZWNJ = '\u200C';
const ZWJ = '\u200D';
const ZWSP = '\u200B';

// Persian "I want" spelled with a ZWNJ between می and خواهم, as typed/stored.
const PERSIAN_WITH_ZWNJ = `می${ZWNJ}خواهم`;
const PERSIAN_WITHOUT_ZWNJ = 'میخواهم';
// Hindi word with an explicit ZWJ, and the same word without it.
const HINDI_WITH_ZWJ = `हिंदी${ZWJ}शब्द`;
const HINDI_WITHOUT_ZWJ = 'हिंदीशब्द';
// Family emoji is a ZWJ sequence: 👨 ZWJ 👩 ZWJ 👧 ZWJ 👦
const FAMILY_WITH_ZWJ = ['👨', '👩', '👧', '👦'].join(ZWJ);
const FAMILY_WITHOUT_ZWJ = ['👨', '👩', '👧', '👦'].join('');

function makeSession(overrides: Partial<TuiSession>): TuiSession {
  return {
    sessionId: 'session-1',
    title: 'Untitled',
    workspaceDir: '/workspace',
    updatedAt: NOW,
    ...overrides,
  };
}

describe('normalizeSessionNameForMatch', () => {
  it('strips ZWNJ so a Persian name matches with or without it', () => {
    expect(normalizeSessionNameForMatch(PERSIAN_WITH_ZWNJ)).toBe(PERSIAN_WITHOUT_ZWNJ);
    expect(sessionNamesEqualForMatch(PERSIAN_WITH_ZWNJ, PERSIAN_WITHOUT_ZWNJ)).toBe(true);
    expect(sessionNamesEqualForMatch(PERSIAN_WITHOUT_ZWNJ, PERSIAN_WITH_ZWNJ)).toBe(true);
  });

  it('strips ZWJ so a Hindi name matches with or without it', () => {
    expect(sessionNamesEqualForMatch(HINDI_WITH_ZWJ, HINDI_WITHOUT_ZWJ)).toBe(true);
    expect(sessionNamesEqualForMatch(HINDI_WITHOUT_ZWJ, HINDI_WITH_ZWJ)).toBe(true);
  });

  it('strips ZWJ inside an emoji ZWJ sequence for matching only', () => {
    expect(sessionNamesEqualForMatch(`${FAMILY_WITH_ZWJ} trip`, `${FAMILY_WITHOUT_ZWJ} trip`)).toBe(
      true,
    );
    // Display/storage are untouched: the stored string still carries its ZWJs.
    expect(FAMILY_WITH_ZWJ).toContain(ZWJ);
  });

  it('strips ZWSP, word joiner, BOM, bidi marks, and soft hyphen', () => {
    expect(sessionNamesEqualForMatch(`hello${ZWSP}world`, 'helloworld')).toBe(true);
    expect(sessionNamesEqualForMatch('hello\u2060world', 'helloworld')).toBe(true);
    expect(sessionNamesEqualForMatch('\uFEFFhello\u200Fworld\u00AD', 'helloworld')).toBe(true);
    expect(sessionNamesEqualForMatch('a\u202Ebc\u061Cd', 'abcd')).toBe(true);
  });

  it('NFC-normalizes both sides so composed and decomposed forms match', () => {
    expect(sessionNamesEqualForMatch('café', 'cafe\u0301')).toBe(true);
  });

  it('leaves plain names unchanged', () => {
    expect(normalizeSessionNameForMatch('Fix the login flow')).toBe('Fix the login flow');
    expect(sessionNamesEqualForMatch('Fix the login flow', 'Fix the login flow')).toBe(true);
    expect(sessionNamesEqualForMatch('Fix the login flow', 'Fix the logout flow')).toBe(false);
  });

  it('keeps exact-name matching case-sensitive (unchanged from before)', () => {
    expect(sessionNamesEqualForMatch('Login Fix', 'login fix')).toBe(false);
  });
});

describe('findSessionByNameForMatch ambiguity', () => {
  it('returns the most recently updated session when names differ only by zero-width chars', () => {
    const older = makeSession({
      sessionId: 'session-older',
      title: PERSIAN_WITH_ZWNJ,
      updatedAt: NOW - 60_000,
    });
    const newer = makeSession({
      sessionId: 'session-newer',
      title: PERSIAN_WITHOUT_ZWNJ,
      updatedAt: NOW,
    });
    // Deterministic regardless of input order: most recent wins, then sessionId ascending.
    expect(findSessionByNameForMatch([older, newer], PERSIAN_WITHOUT_ZWNJ)?.sessionId).toBe(
      'session-newer',
    );
    expect(findSessionByNameForMatch([newer, older], PERSIAN_WITH_ZWNJ)?.sessionId).toBe(
      'session-newer',
    );
  });

  it('breaks equal-timestamp ties by ascending sessionId', () => {
    const b = makeSession({ sessionId: 'session-b', title: `a${ZWSP}b`, updatedAt: NOW });
    const a = makeSession({ sessionId: 'session-a', title: 'ab', updatedAt: NOW });
    expect(findSessionByNameForMatch([b, a], 'ab')?.sessionId).toBe('session-a');
    expect(findSessionByNameForMatch([a, b], 'ab')?.sessionId).toBe('session-a');
  });

  it('returns undefined when no name matches and ignores sessions without a title', () => {
    const untitled = makeSession({ sessionId: 'session-x', title: undefined });
    expect(findSessionByNameForMatch([untitled], 'anything')).toBeUndefined();
    expect(findSessionByNameForMatch([], 'anything')).toBeUndefined();
  });
});

describe('TuiSessionManager search with zero-width characters', () => {
  function createManager(sessions: TuiSession[], initialQuery: string) {
    const onSelect = vi.fn(async () => undefined);
    const manager = new TuiSessionManager({
      sessions,
      workspaceDir: '/workspace',
      now: () => NOW,
      initialQuery,
      onSelect,
      onNew: vi.fn(async () => undefined),
      onRename: vi.fn(async (sessionId: string, title: string) => ({ sessionId, title })),
      onSetArchived: vi.fn(async () => undefined),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    return { manager, onSelect };
  }

  function renderPlain(manager: TuiSessionManager): string {
    return stripVTControlCharacters(manager.render(100).join('\n'));
  }

  it('finds a Persian session by name typed without ZWNJ', async () => {
    const persian = makeSession({
      sessionId: 'session-persian',
      title: `${PERSIAN_WITH_ZWNJ} login`,
      updatedAt: NOW,
    });
    const other = makeSession({
      sessionId: 'session-other',
      title: 'Refactor the runtime',
      updatedAt: NOW - 60_000,
    });
    const { manager, onSelect } = createManager([persian, other], PERSIAN_WITHOUT_ZWNJ);

    expect(renderPlain(manager)).toContain(PERSIAN_WITH_ZWNJ);
    expect(renderPlain(manager)).not.toContain('Refactor the runtime');
    manager.handleInput('\r');
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith('session-persian', false));
  });

  it('finds an emoji-ZWJ session by name typed without ZWJ', () => {
    const family = makeSession({
      sessionId: 'session-family',
      title: `${FAMILY_WITH_ZWJ} trip`,
      updatedAt: NOW,
    });
    const { manager } = createManager([family], FAMILY_WITHOUT_ZWJ);

    expect(renderPlain(manager)).toContain('👨');
    expect(renderPlain(manager)).not.toContain('No matching sessions');
  });

  it('still filters plain names as before (case-insensitive substring search unchanged)', () => {
    const login = makeSession({ sessionId: 'session-login', title: 'Fix the LOGIN flow' });
    const { manager } = createManager([login], 'login');
    expect(renderPlain(manager)).toContain('Fix the LOGIN flow');
  });
});

describe('/resume <name> via TuiSessionFlow.activateSessionReference', () => {
  function createFlow(sessions: TuiSession[]) {
    const loadSessionProjection = vi.fn(async () => undefined);
    const getSession = vi.fn(async (sessionId: string) =>
      sessions.find((s) => s.sessionId === sessionId),
    );
    const listSessionPage = vi.fn(async () => ({ sessions, hasMore: false }));
    const flow = new TuiSessionFlow({
      runtime: { getSession, listSessionPage, createSession: vi.fn(), deleteSession: vi.fn() } as never,
      controller: {
        snapshot: vi.fn(() => ({ session: undefined, sessions })),
        loadSessionProjection,
        startNewSession: vi.fn(),
      } as never,
      stateStore: { dispatch: vi.fn() } as never,
      composerDraft: { discard: vi.fn(async () => undefined) } as never,
      interactionFlow: { deactivate: vi.fn(), recover: vi.fn(async () => undefined) } as never,
      featureFlow: {
        resetSessionState: vi.fn(),
        refreshSelectedModel: vi.fn(async () => undefined),
      } as never,
      queueFlow: { reset: vi.fn(), refresh: vi.fn(async () => []) } as never,
      delegationFlow: { reset: vi.fn(), refresh: vi.fn(async () => undefined) } as never,
      activeRunFlow: { refresh: vi.fn(async () => undefined) },
      goalFlow: { refresh: vi.fn(async () => undefined), reset: vi.fn() },
      runProjection: { markRecoveredTurn: vi.fn() } as never,
      append: vi.fn(),
      onChanged: vi.fn(),
      requestWelcomeRebuild: vi.fn(),
      hasLiveRun: () => false,
    });
    return { flow, loadSessionProjection };
  }

  it('resolves a Persian name typed without ZWNJ', async () => {
    const persian = makeSession({
      sessionId: 'sess-persian',
      title: PERSIAN_WITH_ZWNJ,
      updatedAt: NOW,
    });
    const { flow, loadSessionProjection } = createFlow([persian]);

    await expect(flow.activateSessionReference(PERSIAN_WITHOUT_ZWNJ)).resolves.toBe(true);
    expect(loadSessionProjection).toHaveBeenCalledWith('sess-persian');
  });

  it('resolves a Persian name typed with ZWNJ against a stored name without it', async () => {
    const persian = makeSession({
      sessionId: 'sess-persian',
      title: PERSIAN_WITHOUT_ZWNJ,
      updatedAt: NOW,
    });
    const { flow, loadSessionProjection } = createFlow([persian]);

    await expect(flow.activateSessionReference(PERSIAN_WITH_ZWNJ)).resolves.toBe(true);
    expect(loadSessionProjection).toHaveBeenCalledWith('sess-persian');
  });

  it('picks the most recently updated session when names differ only by ZW chars', async () => {
    const older = makeSession({
      sessionId: 'sess-older',
      title: PERSIAN_WITH_ZWNJ,
      updatedAt: NOW - 60_000,
    });
    const newer = makeSession({
      sessionId: 'sess-newer',
      title: PERSIAN_WITHOUT_ZWNJ,
      updatedAt: NOW,
    });
    const { flow, loadSessionProjection } = createFlow([older, newer]);

    await expect(flow.activateSessionReference(PERSIAN_WITHOUT_ZWNJ)).resolves.toBe(true);
    expect(loadSessionProjection).toHaveBeenCalledWith('sess-newer');
  });

  it('does not resolve a differently-cased name (case-sensitive, unchanged)', async () => {
    const persian = makeSession({
      sessionId: 'sess-persian',
      title: 'Persian Login',
      updatedAt: NOW,
    });
    const { flow, loadSessionProjection } = createFlow([persian]);

    await expect(flow.activateSessionReference('persian login')).resolves.toBe(false);
    expect(loadSessionProjection).not.toHaveBeenCalled();
  });
});
