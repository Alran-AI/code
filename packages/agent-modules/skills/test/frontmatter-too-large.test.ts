import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSkillRegistry, MAX_FRONTMATTER_BYTES } from '../src/registry.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

function skillWithFrontmatterBytes(frontmatterBytes: number, skillName = 'padded'): string {
  const opening = '---\n';
  const closing = '---';
  const prefix = `name: ${skillName}\ndescription: `;
  const suffix = '\ntitle: Padded\npad: x\n';
  const padLength =
    frontmatterBytes - Buffer.byteLength(opening + prefix + suffix + closing, 'utf8');
  return `${opening}${prefix}${'x'.repeat(padLength)}${suffix}${closing}\nBody\n`;
}

async function writeSkill(root: string, name: string, content: string): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  await writeFile(file, content, 'utf8');
  return file;
}

describe('SkillRegistry frontmatter 64KB guard', () => {
  it('blocks oversized, loads at-limit and no-frontmatter siblings', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'skill-fm-'));
    roots.push(root);
    // The registry reports the resolved path; on macOS the tmp dir is a symlink (/var -> /private/var).
    const bigFile = await realpath(
      await writeSkill(root, 'big', skillWithFrontmatterBytes(MAX_FRONTMATTER_BYTES + 1)),
    );
    await writeSkill(root, 'atlimit', skillWithFrontmatterBytes(MAX_FRONTMATTER_BYTES, 'atlimit'));
    await writeSkill(root, 'plain', '# Plain\n\nA skill without frontmatter.\n');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);
    const snapshot = registry.getSnapshot()!;
    const names = snapshot.winners.map((w) => w.name).sort();
    expect(names).toContain('atlimit');
    expect(names).toContain('plain');
    expect(names).not.toContain('padded');

    const diagnostic = snapshot.diagnostics.find((d) => d.code === 'frontmatter_too_large');
    expect(diagnostic).toMatchObject({
      level: 'warning',
      bytes: MAX_FRONTMATTER_BYTES + 1,
      limit: MAX_FRONTMATTER_BYTES,
    });
    const diagnosticPath = diagnostic?.path;
    expect(diagnosticPath).toBeDefined();
    // The registry reports resolved paths (realpath) and so does this test;
    // on macOS the temp directory is a symlink (/var -> /private/var), so the
    // same file can carry two valid spellings. Assert filesystem identity
    // instead of raw path equality, and assert the message embeds the
    // diagnostic's own path rather than an independently formatted alias.
    const [diagnosticStat, bigStat] = await Promise.all([
      stat(diagnosticPath!),
      stat(bigFile),
    ]);
    expect(diagnosticStat.dev).toBe(bigStat.dev);
    expect(diagnosticStat.ino).toBe(bigStat.ino);
    expect(diagnostic?.message).toContain(diagnosticPath);
  });
});
