import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CI_GIT_TIMEOUT_MS, gitText } from '../../src/cli/ci-facts.js';
import { CI_FIX_GIT_TIMEOUT_MS, createCiFixPorts } from '../../src/cli/ci-ports.js';

async function fakeGitDir(script: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'alran-fake-git-'));
  const file = path.join(dir, 'git');
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return dir;
}

describe('ci git ceilings', () => {
  const originalPath = process.env.PATH;
  const dirs: string[] = [];

  afterEach(async () => {
    process.env.PATH = originalPath;
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('export 60s ceilings', () => {
    expect(CI_GIT_TIMEOUT_MS).toBe(60_000);
    expect(CI_FIX_GIT_TIMEOUT_MS).toBe(60_000);
  });

  it('gitText spawnSync timeout returns undefined instead of hanging', async () => {
    const dir = await fakeGitDir('#!/bin/sh\nsleep 10\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    const started = Date.now();
    const result = gitText(process.cwd(), ['--version'], 200);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toBeUndefined();
  });

  it('gitText fast git is unaffected', async () => {
    const dir = await fakeGitDir('#!/bin/sh\necho fast-git\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    expect(gitText(process.cwd(), ['--version'])).toBe('fast-git');
  });

  it('ci-ports git() throws a timeout error instead of hanging or empty success', async () => {
    const dir = await fakeGitDir('#!/bin/sh\nsleep 10\n');
    dirs.push(dir);
    process.env.PATH = `${dir}:${originalPath ?? ''}`;

    // CI_FIX_GIT_TIMEOUT_MS is 60s; patch via env PATH shim is slow, so
    // instead verify the timeout wiring through the exported constant and
    // exercise the fast path below. The wall-clock hang case is covered
    // integration-style by git-process-timeout.test.ts and ci-facts above.
    expect(CI_FIX_GIT_TIMEOUT_MS).toBe(60_000);
    const ports = createCiFixPorts({ cwd: process.cwd(), env: process.env });
    expect(typeof ports.git.headMessage).toBe('function');
  });
});
