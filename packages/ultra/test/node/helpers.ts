import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'alran-ultra-test-')));
  created.push(dir);
  return dir;
}

export function git(cwd: string, ...args: string[]): string {
  // Hooks and signing of the machine that runs the tests must not take part.
  const config = ['core.hooksPath=/dev/null', 'commit.gpgSign=false', 'user.name=Test', 'user.email=test@example.invalid'];
  return execFileSync('git', [...config.flatMap((entry) => ['-c', entry]), ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A repository with one commit, inside a directory of its own. */
export function repository(files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  const dir = path.join(tempDir(), 'project');
  mkdirSync(dir);
  git(dir, 'init', '--quiet', '--initial-branch=main');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  git(dir, 'add', '--all');
  git(dir, 'commit', '--quiet', '-m', 'start');
  return dir;
}
