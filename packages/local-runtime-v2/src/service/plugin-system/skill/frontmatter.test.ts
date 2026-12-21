import { describe, expect, it } from 'vitest';

import { PluginReaderError } from '../plugin/package/reader-errors.js';
import {
  MAX_FRONTMATTER_BYTES,
  measureFrontmatterBytes,
  parseSkillFrontmatter,
} from './frontmatter.js';

function skillWithFrontmatterBytes(frontmatterBytes: number): string {
  const opening = '---\n';
  const closing = '---';
  const prefix = 'name: skill\ndescription: ';
  const suffix = '\npad: x\n';
  // Build a description padding so the measured block (opening line through
  // the closing delimiter, excl. its line terminator) totals the target.
  const padLength = frontmatterBytes - Buffer.byteLength(opening + prefix + suffix + closing, 'utf8');
  return `${opening}${prefix}${'x'.repeat(padLength)}${suffix}${closing}\nBody\n`;
}

describe('skill frontmatter 64KB guard', () => {
  it('measures the whole block incl. delimiters and loads exactly at the limit', () => {
    const content = skillWithFrontmatterBytes(MAX_FRONTMATTER_BYTES);
    expect(measureFrontmatterBytes(content)).toBe(MAX_FRONTMATTER_BYTES);
    expect(() => parseSkillFrontmatter(content, 'skills/big/SKILL.md')).not.toThrow();
  });

  it('blocks limit+1 naming the file', () => {
    const content = skillWithFrontmatterBytes(MAX_FRONTMATTER_BYTES + 1);
    expect(measureFrontmatterBytes(content)).toBe(MAX_FRONTMATTER_BYTES + 1);
    let caught: unknown;
    try {
      parseSkillFrontmatter(content, 'skills/big/SKILL.md');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginReaderError);
    expect(caught).toMatchObject({
      code: 'FRONTMATTER_TOO_LARGE',
      path: 'skills/big/SKILL.md',
      bytes: MAX_FRONTMATTER_BYTES + 1,
      limit: MAX_FRONTMATTER_BYTES,
    });
    expect((caught as Error).message).toContain('skills/big/SKILL.md');
  });

  it('fails closed with the diagnostic when unclosed beyond the cap', () => {
    const content = `---\nname: x\n${'y'.repeat(MAX_FRONTMATTER_BYTES)}\n`;
    let caught: unknown;
    try {
      parseSkillFrontmatter(content, 'skills/unclosed/SKILL.md');
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: 'FRONTMATTER_TOO_LARGE',
      path: 'skills/unclosed/SKILL.md',
    });
    expect(((caught as { bytes?: number }).bytes ?? 0)).toBeGreaterThan(MAX_FRONTMATTER_BYTES);
  });
});
