import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_GIT_TIMEOUT_MS,
  GitTimeoutError,
  git,
  gitStream,
} from './git-process.js';

async function fakeGitDir(script: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'alran-fake-git-'));
  const file = path.join(dir, 'git');
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return dir;
}

describe('git-process timeout ceiling', () => {
  const originalPath = process.env.PATH;
  let dirs: string[] = [];

  beforeEach(() => {
    dirs = [];
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('exports a 60s default ceiling', () => {
    expect(DEFAULT_GIT_TIMEOUT_MS).toBe(60_000);
  });

  it('rejects execFile git() with GIT_TIMEOUT when git hangs', async () => {
    const dir = await fakeGitDir('#!/bin/sh\nsleep 10\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    const started = Date.now();
    const failure = await git(['status'], process.cwd(), { timeoutMs: 200 }).catch(
      (error: unknown) => error,
    );

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failure).toBeInstanceOf(GitTimeoutError);
    expect((failure as GitTimeoutError).code).toBe('GIT_TIMEOUT');
    expect((failure as GitTimeoutError).ms).toBe(200);
  });

  it('rejects spawn gitStream() with GIT_TIMEOUT when git hangs', async () => {
    const dir = await fakeGitDir('#!/bin/sh\nsleep 10\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    const started = Date.now();
    const failure = await gitStream(['status'], process.cwd(), {
      timeoutMs: 200,
      onStdout: () => undefined,
    }).catch((error: unknown) => error);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failure).toBeInstanceOf(GitTimeoutError);
    expect((failure as GitTimeoutError).code).toBe('GIT_TIMEOUT');
    expect((failure as GitTimeoutError).ms).toBe(200);
  });

  it('fast git is unaffected', async () => {
    const dir = await fakeGitDir('#!/bin/sh\necho fast-git\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    const result = await git(['--version'], process.cwd(), { timeoutMs: 5_000 });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('fast-git');
  });
});
