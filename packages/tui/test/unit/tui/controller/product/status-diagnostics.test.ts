import { describe, expect, it } from 'vitest';
import {
  appendFrontmatterTooLargeStatusSection,
  appendFrontmatterTooLargeStatusWarnings,
  formatFrontmatterTooLargeStatusLines,
  MAX_STATUS_SKIPPED_FILES,
  readStatusSkillDiagnostics,
} from '../../../../../src/tui/controller/product/status-diagnostics.js';

function diagnostic(index: number, overrides: Record<string, unknown> = {}) {
  return {
    code: 'frontmatter_too_large',
    level: 'warning',
    path: `/workspace/skills/skill-${index}/SKILL.md`,
    bytes: 65_536 + index,
    limit: 65_536,
    message: `Frontmatter in /workspace/skills/skill-${index}/SKILL.md is too large`,
    ...overrides,
  };
}

describe('formatFrontmatterTooLargeStatusLines', () => {
  it('returns no lines for empty, nullish, or non-array input', () => {
    expect(formatFrontmatterTooLargeStatusLines(undefined)).toEqual([]);
    expect(formatFrontmatterTooLargeStatusLines(null)).toEqual([]);
    expect(formatFrontmatterTooLargeStatusLines([])).toEqual([]);
    expect(formatFrontmatterTooLargeStatusLines({})).toEqual([]);
    expect(formatFrontmatterTooLargeStatusLines('frontmatter_too_large')).toEqual([]);
    expect(formatFrontmatterTooLargeStatusLines(42)).toEqual([]);
  });

  it('formats a single entry with header and plain-integer bytes', () => {
    expect(formatFrontmatterTooLargeStatusLines([diagnostic(0)])).toEqual([
      'Skipped (frontmatter over 64 KB):',
      '/workspace/skills/skill-0/SKILL.md — frontmatter is 65536 bytes (limit 65536)',
    ]);
  });

  it('reads diagnostics from a snapshot-shaped object', () => {
    expect(
      formatFrontmatterTooLargeStatusLines({ diagnostics: [diagnostic(3)] }),
    ).toEqual([
      'Skipped (frontmatter over 64 KB):',
      '/workspace/skills/skill-3/SKILL.md — frontmatter is 65539 bytes (limit 65536)',
    ]);
  });

  it('lists exactly 10 entries without a remainder line', () => {
    const entries = Array.from({ length: 10 }, (_, i) => diagnostic(i));
    const lines = formatFrontmatterTooLargeStatusLines(entries);
    expect(lines).toHaveLength(1 + MAX_STATUS_SKIPPED_FILES);
    expect(lines[0]).toBe('Skipped (frontmatter over 64 KB):');
    expect(lines.at(-1)).toContain('skill-9');
    expect(lines.join('\n')).not.toContain('more');
  });

  it('caps at 10 files and collapses the rest into one remainder line', () => {
    const entries = Array.from({ length: 12 }, (_, i) => diagnostic(i));
    const lines = formatFrontmatterTooLargeStatusLines(entries);
    expect(lines).toHaveLength(1 + MAX_STATUS_SKIPPED_FILES + 1);
    expect(lines.at(-1)).toBe('…and 2 more');
    expect(lines.join('\n')).not.toContain('skill-10');
    expect(lines.join('\n')).not.toContain('skill-11');
  });

  it('skips malformed entries and ignores other diagnostic codes', () => {
    const lines = formatFrontmatterTooLargeStatusLines([
      null,
      undefined,
      'junk',
      42,
      {},
      { code: 'frontmatter_unclosed', path: '/a.md', bytes: 10, limit: 5 },
      { code: 'frontmatter_too_large' },
      { code: 'frontmatter_too_large', path: '', bytes: 10, limit: 5 },
      { code: 'frontmatter_too_large', path: '   ', bytes: 10, limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: 'big', limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: 0, limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: -1, limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: Number.NaN, limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: Number.POSITIVE_INFINITY, limit: 5 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: 10 },
      { code: 'frontmatter_too_large', path: '/a.md', bytes: 10, limit: 0 },
      diagnostic(7),
    ]);
    expect(lines).toEqual([
      'Skipped (frontmatter over 64 KB):',
      '/workspace/skills/skill-7/SKILL.md — frontmatter is 65543 bytes (limit 65536)',
    ]);
  });

  it('truncates fractional byte counts to plain integers', () => {
    const lines = formatFrontmatterTooLargeStatusLines([
      diagnostic(0, { bytes: 65_536.9, limit: 65_536.2 }),
    ]);
    expect(lines[1]).toBe(
      '/workspace/skills/skill-0/SKILL.md — frontmatter is 65536 bytes (limit 65536)',
    );
  });
});

describe('readStatusSkillDiagnostics', () => {
  it('returns undefined for missing runtimes and runtimes without a reader', async () => {
    await expect(readStatusSkillDiagnostics(undefined)).resolves.toBeUndefined();
    await expect(readStatusSkillDiagnostics(null)).resolves.toBeUndefined();
    await expect(readStatusSkillDiagnostics({})).resolves.toBeUndefined();
  });

  it('prefers an explicit getSkillDiagnostics reader', async () => {
    const diagnostics = [diagnostic(0)];
    const runtime = {
      getSkillDiagnostics: async () => diagnostics,
      listSkills: async () => ({ skills: [], hasMore: false, diagnostics: [] }),
    };
    await expect(readStatusSkillDiagnostics(runtime)).resolves.toBe(diagnostics);
  });

  it('falls back to an additive diagnostics array on listSkills', async () => {
    const diagnostics = [diagnostic(2)];
    const runtime = {
      listSkills: async () => ({ skills: [], hasMore: false, diagnostics }),
    };
    await expect(readStatusSkillDiagnostics(runtime)).resolves.toBe(diagnostics);
  });

  it('returns undefined when listSkills carries no diagnostics', async () => {
    const runtime = {
      listSkills: async () => ({ skills: [{ name: 'demo' }], hasMore: false }),
    };
    await expect(readStatusSkillDiagnostics(runtime)).resolves.toBeUndefined();
  });

  it('swallows reader failures', async () => {
    await expect(
      readStatusSkillDiagnostics({
        getSkillDiagnostics: async () => {
          throw new Error('boom');
        },
      }),
    ).resolves.toBeUndefined();
    await expect(
      readStatusSkillDiagnostics({
        listSkills: async () => {
          throw new Error('boom');
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe('appendFrontmatterTooLargeStatusWarnings', () => {
  it('returns the original report unchanged when there are no valid entries', () => {
    const report = { title: 'Alran status', sections: [], warnings: ['existing'] };
    expect(appendFrontmatterTooLargeStatusWarnings(report, [])).toBe(report);
    expect(appendFrontmatterTooLargeStatusWarnings(report, undefined)).toBe(report);
  });

  it('appends the section lines to existing warnings without mutating the report', () => {
    const report = { title: 'Alran status', sections: [], warnings: ['existing'] };
    const next = appendFrontmatterTooLargeStatusWarnings(report, [diagnostic(4)]);
    expect(next).not.toBe(report);
    expect(report.warnings).toEqual(['existing']);
    expect(next.warnings).toEqual([
      'existing',
      'Skipped (frontmatter over 64 KB):',
      '/workspace/skills/skill-4/SKILL.md — frontmatter is 65540 bytes (limit 65536)',
    ]);
  });
});

describe('appendFrontmatterTooLargeStatusSection', () => {
  it('leaves content byte-identical when there are no valid entries', () => {
    const base = 'Alran status\nAccount: Connected';
    expect(appendFrontmatterTooLargeStatusSection(base, [])).toBe(base);
    expect(appendFrontmatterTooLargeStatusSection(base, undefined)).toBe(base);
    expect(
      appendFrontmatterTooLargeStatusSection(base, [{ code: 'other' }]),
    ).toBe(base);
  });

  it('appends the section after a blank line when entries exist', () => {
    const base = 'Alran status\nAccount: Connected';
    expect(appendFrontmatterTooLargeStatusSection(base, [diagnostic(1)])).toBe(
      [
        'Alran status',
        'Account: Connected',
        '',
        'Skipped (frontmatter over 64 KB):',
        '/workspace/skills/skill-1/SKILL.md — frontmatter is 65537 bytes (limit 65536)',
      ].join('\n'),
    );
  });
});
