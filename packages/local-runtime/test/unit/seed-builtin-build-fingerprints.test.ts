import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeSeedFingerprints } from '../../../../scripts/lib/seed-fingerprints.mjs';
import { seedBuiltinSkills } from '../../src/skills/seed-builtin.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function skillTree() {
  const root = mkdtempSync(path.join(tmpdir(), 'alran-seed-'));
  roots.push(root);
  const source = path.join(root, 'source');
  const builtinSkillsDir = path.join(root, 'seeded');
  for (const [name, frontmatter] of [
    ['alpha', 'name: alpha'],
    ['gone', 'name: gone\nretired: true'],
  ]) {
    mkdirSync(path.join(source, name!, 'references'), { recursive: true });
    writeFileSync(path.join(source, name!, 'SKILL.md'), `---\n${frontmatter}\n---\nbody\n`);
    writeFileSync(path.join(source, name!, 'references', 'a.md'), 'a\n');
  }
  const seed = () => seedBuiltinSkills({ builtinSkillsDir, sourceDirs: [source] });
  const marker = () => readFileSync(path.join(builtinSkillsDir, '.seed-fingerprint'), 'utf8');
  return { source, builtinSkillsDir, seed, marker };
}

describe('build-time seed fingerprints', () => {
  it('give the same marker as hashing the files on start, without retired skills', () => {
    const tree = skillTree();
    tree.seed();
    const hashedOnStart = tree.marker();

    writeSeedFingerprints(tree.source);
    const written = JSON.parse(
      readFileSync(path.join(tree.source, '.seed-fingerprints.json'), 'utf8'),
    ) as { skills: Record<string, unknown> };
    expect(Object.keys(written.skills)).toEqual(['alpha']);

    // An unchanged marker means nothing is copied again.
    writeFileSync(path.join(tree.builtinSkillsDir, 'alpha', 'kept'), 'x');
    tree.seed();
    expect(tree.marker()).toBe(hashedOnStart);
    expect(readFileSync(path.join(tree.builtinSkillsDir, 'alpha', 'kept'), 'utf8')).toBe('x');
  });
});
