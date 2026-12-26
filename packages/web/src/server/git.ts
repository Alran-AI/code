/** The git panel and file viewer: read-only, through the `git` of this machine. */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { GitStatus } from '../shared/protocol.js';

const run = promisify(execFile);
const MAX_FILE = 1_000_000;
const MAX_FILES = 20_000;

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.quotepath=off', ...args], {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 20_000,
  });
  return stdout;
}

export async function repositoryRoot(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return undefined;
  }
}

export async function gitStatus(cwd: string): Promise<GitStatus | null> {
  const root = await repositoryRoot(cwd);
  if (!root) return null;
  const [branch, status, log] = await Promise.all([
    git(root, ['branch', '--show-current']),
    git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    git(root, ['log', '-30', '--format=%H%x00%s%x00%an%x00%ct']).catch(() => ''),
  ]);
  const files: GitStatus['files'] = [];
  const parts = status.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.length < 4) continue;
    const code = part.slice(0, 2);
    files.push({
      path: part.slice(3),
      status: code.trim() || code,
      staged: code[0] !== ' ' && code[0] !== '?',
    });
    // A rename is followed by the old name.
    if (code.startsWith('R') || code.startsWith('C')) index += 1;
  }
  return {
    root,
    branch: branch.trim() || '(detached)',
    files,
    commits: log
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', subject = '', author = '', at = '0'] = line.split('\0');
        return { hash, subject, author, at: Number(at) * 1000 };
      }),
  };
}

/** A path inside `root`, or nothing: links and `..` do not lead out. */
export function inside(root: string, relative: string): string | undefined {
  const target = path.resolve(root, relative);
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    real = target;
  }
  const from = path.relative(realpathSync(root), real);
  return from.startsWith('..') || path.isAbsolute(from) ? undefined : target;
}

export async function gitDiff(cwd: string, file: string): Promise<string> {
  const root = await repositoryRoot(cwd);
  if (!root || !inside(root, file)) return '';
  const tracked = await git(root, ['ls-files', '--', file]);
  if (!tracked.trim()) {
    const text = readText(root, file);
    return text === undefined
      ? ''
      : `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n${text.replace(/\n$/u, '').replaceAll(/^/gmu, '+')}`;
  }
  return git(root, ['diff', '--no-ext-diff', 'HEAD', '--', file]).catch(() =>
    git(root, ['diff', '--no-ext-diff', '--cached', '--', file]),
  );
}

export async function commitDiff(cwd: string, hash: string): Promise<string> {
  if (!/^[0-9a-f]{7,64}$/u.test(hash)) return '';
  return git(cwd, ['show', '--no-ext-diff', '--format=commit %H%nAuthor: %an%n%n%B', hash]);
}

export async function rangeDiff(cwd: string, base: string, commit: string): Promise<string> {
  if (![base, commit].every((value) => /^[0-9a-f]{7,64}$/u.test(value))) return '';
  return git(cwd, ['diff', '--no-ext-diff', `${base}..${commit}`]);
}

/** The text of a file, or nothing when it is missing, binary or too large. */
export function readText(root: string, relative: string): string | undefined {
  const target = inside(root, relative);
  if (!target) return undefined;
  try {
    const info = statSync(target);
    if (!info.isFile() || info.size > MAX_FILE) return undefined;
    const content = readFileSync(target);
    return content.includes(0) ? undefined : content.toString('utf8');
  } catch {
    return undefined;
  }
}

const SKIPPED = new Set(['.git', 'node_modules', 'dist', '.alran', '.cache']);

/** The files of a workspace, as git sees them, or by looking when it is no repository. */
export async function listFiles(cwd: string): Promise<string[]> {
  try {
    const out = await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    return out.split('\0').filter(Boolean).slice(0, MAX_FILES);
  } catch {
    const files: string[] = [];
    const walk = (directory: string, prefix: string, depth: number): void => {
      if (depth > 8 || files.length >= MAX_FILES) return;
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SKIPPED.has(entry.name)) continue;
        const relative = `${prefix}${entry.name}`;
        if (entry.isDirectory()) walk(path.join(directory, entry.name), `${relative}/`, depth + 1);
        else if (entry.isFile()) files.push(relative);
      }
    };
    walk(cwd, '', 0);
    return files;
  }
}

/** Best matches first: the name, then the path, then the letters in order. */
export function matchFiles(files: readonly string[], query: string, limit = 30): string[] {
  const needle = query.toLowerCase();
  if (!needle) return files.slice(0, limit);
  const scored: { file: string; score: number }[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    let score: number;
    if (name.startsWith(needle)) score = 0;
    else if (name.includes(needle)) score = 1;
    else if (lower.includes(needle)) score = 2;
    else {
      let at = 0;
      for (const char of lower) if (char === needle[at]) at += 1;
      if (at < needle.length) continue;
      score = 3;
    }
    scored.push({ file, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.file.length - b.file.length)
    .slice(0, limit)
    .map(({ file }) => file);
}
