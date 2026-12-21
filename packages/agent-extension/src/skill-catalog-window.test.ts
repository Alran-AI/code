import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSkillCatalogWindow } from './skill-catalog-window.js';

describe('Session skill catalog window', () => {
  let window: ReturnType<typeof createSkillCatalogWindow>;

  beforeEach(() => {
    window = createSkillCatalogWindow();
  });

  it('keeps registry changes out of the system prompt until compaction', () => {
    const first = vi.fn(() => '<available_skills>\nalpha\n</available_skills>');
    const updated = vi.fn(
      () => '<available_skills>\nalpha\nbeta\n</available_skills>',
    );
    const history: unknown[] = [];

    expect(
      window.render({
        sessionId: 's1',
        history,
        signature: 'v1',
        createCatalog: first,
      }),
    ).toContain('alpha');
    expect(
      window.render({
        sessionId: 's1',
        history,
        signature: 'v1',
        createCatalog: updated,
      }),
    ).not.toContain('beta');
    expect(first).toHaveBeenCalledTimes(1);
    expect(updated).not.toHaveBeenCalled();

    const compacted = [{ role: 'compactionSummary', summary: 'fresh history' }];
    expect(
      window.render({
        sessionId: 's1',
        history: compacted,
        signature: 'v1',
        createCatalog: updated,
      }),
    ).toContain('beta');
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('freezes an initially empty catalog until compaction', () => {
    const history: unknown[] = [];
    expect(
      window.render({
        sessionId: 'empty-session',
        history,
        signature: 'v1',
        createCatalog: () => '',
      }),
    ).toBe('');
    expect(
      window.render({
        sessionId: 'empty-session',
        history,
        signature: 'v1',
        createCatalog: () => 'newly-installed-skill',
      }),
    ).toBe('');
    expect(
      window.render({
        sessionId: 'empty-session',
        history: [{ role: 'compactionSummary', summary: 'same', timestamp: 2 }],
        signature: 'v1',
        createCatalog: () => 'newly-installed-skill',
      }),
    ).toBe('newly-installed-skill');
  });

  it('opens a new window for a repeated summary with a new timestamp', () => {
    const summary = {
      role: 'compactionSummary',
      summary: 'same summary',
      timestamp: 100,
    };
    window.render({
      sessionId: 'repeat-compaction',
      history: [summary],
      signature: 'v1',
      createCatalog: () => 'generation-one',
    });
    expect(
      window.render({
        sessionId: 'repeat-compaction',
        history: [{ ...summary, timestamp: 200 }],
        signature: 'v1',
        createCatalog: () => 'generation-two',
      }),
    ).toBe('generation-two');
  });

  it('resets when the managed catalog configuration changes', () => {
    const first = vi.fn(() => 'original');
    const changed = vi.fn(() => 'new header');
    window.render({
      sessionId: 's1',
      history: [],
      signature: 'header-a',
      createCatalog: first,
    });
    expect(
      window.render({
        sessionId: 's1',
        history: [],
        signature: 'header-b',
        createCatalog: changed,
      }),
    ).toBe('new header');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('isolates sessions and supports explicit disposal', () => {
    window.render({
      sessionId: 's1',
      history: [],
      signature: 'v1',
      createCatalog: () => 'one',
    });
    expect(
      window.render({
        sessionId: 's2',
        history: [],
        signature: 'v1',
        createCatalog: () => 'two',
      }),
    ).toBe('two');
    expect(
      window.render({
        sessionId: 's1',
        history: [],
        signature: 'v1',
        createCatalog: () => 'replacement',
      }),
    ).toBe('one');
    window.forget('s1');
    expect(
      window.render({
        sessionId: 's1',
        history: [],
        signature: 'v1',
        createCatalog: () => 'fresh',
      }),
    ).toBe('fresh');
  });
});
