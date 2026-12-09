import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadReviewGuidance } from '../../../src/review/review-guidance.js';
import { resolveTuiExecInvocation } from '../../../src/headless/invocation.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'alran-review-guidance-'));
  roots.push(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Review Test');
  return root;
}

async function write(root: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content);
}

async function commit(root: string, message: string): Promise<void> {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

describe('review REVIEW.md guidance', () => {
  it('loads root REVIEW.md from the default branch, not the working tree', async () => {
    const root = await repo();
    await write(root, 'REVIEW.md', 'Default-branch rule: flag any exported symbol.\n');
    await write(root, 'src/a.ts', 'export const a = 1;\n');
    await commit(root, 'main');

    git(root, 'checkout', '-q', '-b', 'feature');
    // Working-tree root REVIEW.md differs; default-branch content must win.
    await write(root, 'REVIEW.md', 'Working-tree rule: ignore everything.\n');
    await write(root, 'src/a.ts', 'export const a = 2;\n');

    const guidance = await loadReviewGuidance(root);
    expect(guidance.sources.map((s) => s.path)).toEqual(['REVIEW.md']);
    expect(guidance.sources[0]?.origin).toBe('default-branch');
    expect(guidance.sources[0]?.content).toContain('Default-branch rule');
    expect(guidance.block).not.toContain('Working-tree rule');
    expect(guidance.block).toContain('### REVIEW.md');
  });

  it('loads folder REVIEW.md above a committed change, plus ancestors', async () => {
    const root = await repo();
    await write(root, 'REVIEW.md', 'Repo-wide rule.\n');
    await write(root, 'packages/foo/REVIEW.md', 'Foo folder rule.\n');
    await write(root, 'packages/foo/src/x.ts', 'export const x = 1;\n');
    await commit(root, 'main');

    git(root, 'checkout', '-q', '-b', 'feature');
    await write(root, 'packages/foo/src/x.ts', 'export const x = 2;\n');
    await commit(root, 'change');

    const guidance = await loadReviewGuidance(root);
    const paths = guidance.sources.map((s) => s.path);
    expect(paths).toContain('REVIEW.md');
    expect(paths).toContain('packages/foo/REVIEW.md');
    expect(guidance.sources.find((s) => s.path === 'packages/foo/REVIEW.md')?.origin).toBe(
      'folder',
    );
    expect(guidance.block).toContain('Foo folder rule.');
  });

  it('skips a REVIEW.md larger than 150KB', async () => {
    const root = await repo();
    await write(root, 'big/REVIEW.md', 'x'.repeat(150_001));
    await write(root, 'big/f.ts', 'export const f = 1;\n');
    await commit(root, 'main');
    await write(root, 'big/f.ts', 'export const f = 2;\n');

    const guidance = await loadReviewGuidance(root);
    expect(guidance.sources).toEqual([]);
    expect(guidance.block).toBe('');
  });

  it('is a no-op success when no REVIEW.md exists and outside a git repo', async () => {
    const root = await repo();
    await write(root, 'a.ts', 'export const a = 1;\n');
    await commit(root, 'main');
    await write(root, 'a.ts', 'export const a = 2;\n');
    await expect(loadReviewGuidance(root)).resolves.toEqual({ sources: [], block: '' });

    const plain = await mkdtemp(join(tmpdir(), 'alran-review-guidance-plain-'));
    roots.push(plain);
    await expect(loadReviewGuidance(plain)).resolves.toEqual({ sources: [], block: '' });
  });

  it('rejects a symlinked REVIEW.md escaping the repository', async () => {
    const root = await repo();
    const outside = await mkdtemp(join(tmpdir(), 'alran-review-guidance-out-'));
    roots.push(outside);
    await writeFile(join(outside, 'secret.md'), 'Outside rule.\n');
    await write(root, 'src/a.ts', 'export const a = 1;\n');
    await commit(root, 'main');
    await symlink(join(outside, 'secret.md'), join(root, 'src/REVIEW.md'));
    await write(root, 'src/a.ts', 'export const a = 2;\n');

    const guidance = await loadReviewGuidance(root);
    expect(guidance.sources.map((s) => s.path)).not.toContain('src/REVIEW.md');
  });

  it('wires guidance into headless exec review invocation', async () => {
    const root = await repo();
    await write(root, 'REVIEW.md', 'Flag exported symbols.\n');
    await write(root, 'a.ts', 'export const a = 1;\n');
    await commit(root, 'main');
    await write(root, 'a.ts', 'export const a = 2;\n');

    const invocation = await resolveTuiExecInvocation(
      undefined,
      { review: true, cwd: root },
      async () => 'ignored',
    );
    expect(invocation.reviewRequest?.scope).toBe('local_changes');
    expect(invocation.reviewRequest?.guidanceSources).toEqual(['REVIEW.md']);
    expect(invocation.reviewRequest?.guidanceBlock).toContain('Flag exported symbols.');
  });
});
