import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { git, gitStream } from './git-process.js';

const ESC = '\x1b';

function rawGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Create a repo with one committed file, then a working-tree modification. */
async function makeRepo(extraConfig: [string, string][]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'alran-git-color-'));
  rawGit(dir, ['init', '--quiet']);
  rawGit(dir, ['config', 'user.email', 'test@example.com']);
  rawGit(dir, ['config', 'user.name', 'Test']);
  for (const [key, value] of extraConfig) rawGit(dir, ['config', key, value]);
  await writeFile(path.join(dir, 'file.txt'), 'alpha\nbeta\n', 'utf8');
  rawGit(dir, ['add', '--all']);
  rawGit(dir, ['commit', '--quiet', '-m', 'init']);
  await writeFile(path.join(dir, 'file.txt'), 'alpha\nchanged\n', 'utf8');
  return dir;
}

describe('git-process color suppression (color.ui/color.diff=always)', () => {
  let dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  it.each([
    ['color.ui', 'always'],
    ['color.diff', 'always'],
  ] as const)('git() diff has no ANSI escapes under %s=always', async (key, value) => {
    const dir = await makeRepo([[key, value]]);
    dirs.push(dir);

    // Sanity: raw git would really emit color here (always forces it).
    const raw = rawGit(dir, ['diff', '--no-ext-diff', '--', 'file.txt']);
    expect(raw).toContain(ESC);

    const result = await git(['diff', '--no-ext-diff', '--', 'file.txt'], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(ESC);
    expect(result.stdout).toContain('+changed');
    expect(result.stdout).toContain('@@');
  });

  it('gitStream() diff has no ANSI escapes under color.ui=always', async () => {
    const dir = await makeRepo([['color.ui', 'always']]);
    dirs.push(dir);

    let out = '';
    const result = await gitStream(['diff', '--no-ext-diff', '--', 'file.txt'], dir, {
      onStdout: (chunk) => {
        out += chunk;
      },
    });
    expect(result.code).toBe(0);
    expect(out).not.toContain(ESC);
    expect(out).toContain('+changed');
  });

  it('git() status (session-start context) has no ANSI escapes under color.ui=always', async () => {
    const dir = await makeRepo([['color.ui', 'always']]);
    dirs.push(dir);

    const result = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(ESC);
    expect(result.stdout).toContain('file.txt');
  });

  it('output equals raw `git -c color.ui=never diff` (default repo unchanged)', async () => {
    const dir = await makeRepo([]);
    dirs.push(dir);

    const expected = rawGit(dir, [
      '-c',
      'color.ui=never',
      '-c',
      'color.diff=never',
      'diff',
      '--no-ext-diff',
      '--',
      'file.txt',
    ]);
    const result = await git(['diff', '--no-ext-diff', '--', 'file.txt'], dir);
    expect(result.stdout).toBe(expected);
  });
});
