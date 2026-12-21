/**
 * Merges without a working tree.
 *
 * The merge is computed in the object database and becomes visible through one
 * compare-and-swap of a ref. There is no state in between that a crash could
 * leave behind, and the user's checkout is not involved.
 */

import { Git } from './git.js';

export type MergeResult =
  | { readonly status: 'merged'; readonly commit: string; readonly files: readonly string[] }
  | { readonly status: 'unchanged'; readonly commit: string }
  | { readonly status: 'conflict'; readonly files: readonly string[]; readonly detail: string };

const TRAILER = 'Ultra-Effect';

export class Integrator {
  private readonly git: Git;

  constructor(repository: string) {
    this.git = new Git(repository);
  }

  resolve(ref: string): Promise<string | undefined> {
    return this.git.resolve(ref);
  }

  /** Creates a ref once; an existing one keeps its value. */
  async ensureRef(ref: string, commit: string): Promise<string> {
    await this.git.try(['update-ref', ref, commit, '']);
    const current = await this.git.resolve(ref);
    if (!current) throw new Error(`cannot create ${ref}`);
    return current;
  }

  /** Moves a ref, but only from where the caller believes it to be. */
  async moveRef(ref: string, to: string, from: string | undefined): Promise<boolean> {
    const { code } = await this.git.try(['update-ref', ref, to, from ?? '']);
    return code === 0 || (await this.git.resolve(ref)) === to;
  }

  async merge(input: {
    readonly ref: string;
    readonly commit: string;
    /** Identity of the effect; written into the commit so recovery can find it. */
    readonly key: string;
    readonly message: string;
  }): Promise<MergeResult> {
    const already = await this.find(input.ref, input.key);
    if (already) return already;
    for (;;) {
      const head = await this.git.resolve(input.ref);
      if (!head) throw new Error(`${input.ref} does not exist`);
      if ((await this.git.try(['merge-base', '--is-ancestor', input.commit, head])).code === 0) {
        return { status: 'unchanged', commit: head };
      }
      const result = await this.git.try([
        'merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', head, input.commit,
      ]);
      if (result.code > 1) throw new Error(`git merge-tree failed: ${result.stderr.trim()}`);
      const [tree = '', ...conflicts] = result.stdout.split('\0').filter((part) => part.length > 0);
      if (result.code === 1) {
        const files = [...new Set(conflicts)];
        return { status: 'conflict', files, detail: `conflicts in ${files.join(', ')}` };
      }
      const commit = await this.git.run([
        'commit-tree', tree, '-p', head, '-p', input.commit,
        '-m', input.message, '-m', `${TRAILER}: ${input.key}`,
      ]);
      if (await this.moveRef(input.ref, commit, head)) {
        return { status: 'merged', commit, files: await this.git.changedFiles(head, commit) };
      }
    }
  }

  /** The merge an earlier process made for this effect, if it got that far. */
  async find(ref: string, key: string): Promise<MergeResult | undefined> {
    const log = await this.git.run([
      'log', '--first-parent', '--merges', '-z', `--format=%H %(trailers:key=${TRAILER},valueonly)`, ref,
    ]);
    for (const entry of log.split('\0')) {
      const [commit, ...value] = entry.trim().split(' ');
      if (commit && value.join(' ').trim() === key) {
        return { status: 'merged', commit, files: await this.git.changedFiles(`${commit}^1`, commit) };
      }
    }
    return undefined;
  }
}
