import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { isSensitiveSearchPath, isSensitiveSearchRoot } from './local-sensitive.js';

/**
 * What to say about a path that is not what the model took it for. A model then usually spends a
 * search, or a second guess, on finding out what is there.
 */

const MAX_LISTED = 100;
const MAX_NAMED = 3;
/** Enough for a project of usual size, and done in a moment for any other. */
const MAX_VISITED = 5000;
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', 'coverage', 'out']);

/** The entries of a directory, or undefined if it is none that may be listed. */
export async function describeDirectory(path: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isDirectory() || (await isSensitiveSearchRoot(path))) return undefined;
    const entries = await readdir(path, { withFileTypes: true });
    const names = entries
      .filter((entry) => !isSensitiveSearchPath(join(path, entry.name)))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b));
    if (names.length === 0) {
      return `${path} is a directory, not a file. ${entries.length === 0 ? 'It is empty.' : ''}`.trim();
    }
    const more = names.length - MAX_LISTED;
    return [
      `${path} is a directory, not a file. It contains:`,
      ...names.slice(0, MAX_LISTED),
      ...(more > 0 ? [`… and ${more} more. Use \`glob\` to search it.`] : []),
    ].join('\n');
  } catch {
    return undefined;
  }
}

/**
 * Names files that exist and were probably meant: a similar name in the same directory, or the same
 * name elsewhere in the workspace. Nothing outside of the workspace is looked at.
 */
export async function missingPathHint(path: string, workspaceRoot: string): Promise<string> {
  try {
    if (!isWithin(workspaceRoot, path) || isSensitiveSearchPath(path)) return '';
    const wanted = basename(path);
    const near = (await filesIn(dirname(path))).filter((name) => isAlike(wanted, name));
    const found =
      near.length > 0
        ? near.map((name) => join(dirname(path), name))
        : await filesNamed(workspaceRoot, wanted);
    const named = found.filter((file) => !isSensitiveSearchPath(file)).slice(0, MAX_NAMED);
    return named.length > 0 ? `\nThere is no such file. Did you mean ${named.join(' or ')}?` : '';
  } catch {
    return '';
  }
}

function isWithin(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside);
}

async function filesIn(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Breadth first, so that what lies near the root is found first. */
async function filesNamed(root: string, name: string): Promise<string[]> {
  const wanted = name.toLowerCase();
  const found: string[] = [];
  const queue = [root];
  let visited = 0;
  for (let at = 0; at < queue.length && visited < MAX_VISITED && found.length < MAX_NAMED; at += 1) {
    const directory = queue[at]!;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    visited += entries.length;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIPPED.has(entry.name)) {
          queue.push(join(directory, entry.name));
        }
      } else if (entry.name.toLowerCase() === wanted) {
        found.push(join(directory, entry.name));
      }
    }
  }
  return found;
}

/** The same name with another extension or other capitals, or one or two letters off. */
function isAlike(wanted: string, name: string): boolean {
  const a = wanted.toLowerCase();
  const b = name.toLowerCase();
  if (a === b) return true;
  const stem = (file: string) => file.slice(0, file.length - extname(file).length);
  if (stem(a).length > 2 && stem(a) === stem(b)) return true;
  const allowed = stem(a).length > 6 ? 2 : stem(a).length > 3 ? 1 : 0;
  return extname(a) === extname(b) && allowed > 0 && distance(stem(a), stem(b)) <= allowed;
}

/** Edits from one name to the other: a letter added, dropped, changed, or two swapped. */
function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return Infinity;
  let beforeLast: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      let cost = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, beforeLast[j - 2]! + 1);
      }
      row.push(cost);
    }
    beforeLast = last;
    last = row;
  }
  return last[b.length]!;
}
