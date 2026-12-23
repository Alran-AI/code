/** Reads from git what a commit changed, for the rules in `policy/guard`. */

import type { Change } from '../policy/index.js';
import type { Git } from './git.js';

/** Larger than anything a person or a reviewer would read. */
export const MAX_DIFF = 4 * 1024 * 1024;

/** Attributes and settings of the project must not hide a file from the diff. */
export function diffOf(git: Git, base: string, commit: string): Promise<string> {
  return git.run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', base, commit]);
}

export async function changeOf(git: Git, base: string, commit: string): Promise<Change> {
  const raw = (await git.run(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', base, commit])).split('\0');
  const files: string[] = [];
  const existing: string[] = [];
  const links: { path: string; target: string }[] = [];
  const manifests: { path: string; before?: string; after?: string }[] = [];
  const blob = async (id: string): Promise<string | undefined> => (/^0+$/u.test(id) ? undefined : git.run(['cat-file', 'blob', id]));
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [, mode, from = '', to = '', status] = raw[index]!.split(' ');
    const file = raw[index + 1]!;
    files.push(file);
    if (status !== 'A') existing.push(file);
    if (mode === '120000') links.push({ path: file, target: (await blob(to)) ?? '' });
    else if (/(?:^|\/)package\.json$/u.test(file)) {
      const [before, after] = [await blob(from), await blob(to)];
      manifests.push({ path: file, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) });
    }
  }
  return { files, existing, links, manifests, diff: await diffOf(git, base, commit) };
}
