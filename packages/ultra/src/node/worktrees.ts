/** Workspaces as git worktrees. */

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CommandResult, CommandSpec, Loan, Snapshot, Workspace, Workspaces } from '../engine/index.js';
import { Git } from './git.js';
import { Processes } from './processes.js';
import { fileNameFor, writeAtomic } from './run-dir.js';

/** Remembers the commit a workspace started from; its HEAD is up to the worker. */
const BASE_FILE = 'alran-ultra-base';

export interface WorktreesOptions {
  /** The user's repository. Its checkout and branches are never touched. */
  readonly repository: string;
  /** Directory for this run's workspaces, outside the repository. */
  readonly root: string;
  readonly processes: Processes;
}

/** Installed, not built, and therefore not in git. */
const DEPENDENCIES = new Set(['node_modules', '.venv', 'venv', 'vendor']);

/** The worker left something that cannot become a commit. */
export class UnusableWorkspace extends Error {}

/**
 * Git records a repository inside a repository as a bare commit id, so its files
 * would silently be missing from the result. The worker has to resolve that.
 */
async function refuseNestedRepositories(git: Git): Promise<void> {
  const out = await git.run(['ls-files', '--others', '--exclude-standard', '-z']);
  // Only a repository is listed as a directory here; everything else is a file.
  const nested = out.split('\0').filter((file) => file.endsWith('/'));
  if (nested.length === 0) return;
  throw new UnusableWorkspace(
    `the workspace contains another git repository: ${nested.join(', ')} (remove its .git directory, or ignore it)`,
  );
}

export class Worktrees implements Workspaces {
  private readonly git: Git;
  /** Git locks its worktree list; taking turns is simpler than retrying. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: WorktreesOptions) {
    this.git = new Git(options.repository);
    mkdirSync(options.root, { recursive: true });
  }

  private dirFor(id: string): string {
    return path.join(realpathSync(this.options.root), fileNameFor(id));
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work);
    this.turn = next.catch(() => {});
    return next;
  }

  async create(input: { readonly id: string; readonly ref: string }): Promise<Workspace> {
    const base = await this.git.resolve(input.ref);
    if (!base) throw new Error(`cannot create a workspace: ${input.ref} does not exist`);
    const dir = this.dirFor(input.id);
    await this.destroy(input.id);
    await this.inTurn(() => this.git.run(['worktree', 'add', '--quiet', '--detach', dir, base]));
    const workspace = { id: input.id, dir, base, ...(await this.surroundings(dir)) };
    // Written last, so a workspace that can be opened is one that is complete.
    writeAtomic(path.join(await this.adminDir(dir), BASE_FILE), base);
    return workspace;
  }

  /** The workspace an earlier supervisor created, if it is still there. */
  async open(id: string): Promise<Workspace | undefined> {
    const dir = this.dirFor(id);
    try {
      const head = readFileSync(path.join(await this.adminDir(dir), BASE_FILE), 'utf8').trim();
      return { id, dir, base: head, ...(await this.surroundings(dir)) };
    } catch {
      return undefined;
    }
  }

  run(workspace: Workspace, command: CommandSpec): Promise<CommandResult> {
    return this.options.processes.start({ ...command, cwd: workspace.dir });
  }

  reattach(command: CommandSpec): Promise<CommandResult | undefined> {
    return this.options.processes.reattach(command);
  }

  async snapshot(workspace: Workspace, message: string): Promise<Snapshot> {
    const scratch = mkdtempSync(path.join(tmpdir(), 'alran-ultra-index-'));
    try {
      // Git is told where its data is instead of reading the workspace's `.git`
      // file, which the worker could have replaced. A private index leaves the
      // worker's own index alone.
      const git = new Git(workspace.dir, {
        GIT_DIR: await this.adminDir(workspace.dir),
        GIT_WORK_TREE: workspace.dir,
        GIT_INDEX_FILE: path.join(scratch, 'index'),
      });
      await git.run(['read-tree', workspace.base]);
      await refuseNestedRepositories(git);
      await git.run(['add', '--all', '.']);
      const tree = await git.run(['write-tree']);
      const files = await this.git.changedFiles(workspace.base, tree);
      if (files.length === 0) return { commit: workspace.base, files };
      const commit = await this.git.run(['commit-tree', tree, '-p', workspace.base, '-m', message]);
      return { commit, files };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async fork(workspace: Workspace, id: string): Promise<Workspace> {
    const { commit } = await this.snapshot(workspace, `fork ${workspace.id}`);
    return this.create({ id, ref: commit });
  }

  destroy(id: string): Promise<void> {
    return this.remove(this.dirFor(id));
  }

  /** Destroys every workspace below this root, at the end of a run. */
  async clear(): Promise<void> {
    const root = realpathSync(this.options.root);
    for (const name of readdirSync(root)) await this.remove(path.join(root, name));
  }

  private remove(dir: string): Promise<void> {
    return this.inTurn(async () => {
      // Also forgets a workspace whose directory is gone. Never `worktree prune`: the
      // user may have worktrees of their own on a disk that is not there right now.
      await this.git.try(['worktree', 'remove', '--force', '--force', dir]);
      // What git left behind is inside our own root; `fileNameFor` cannot leave it.
      rmSync(dir, { recursive: true, force: true });
    });
  }

  /**
   * What the user has installed, so that a workspace can build and test without
   * a network and without a copy of its own.
   */
  private async dependencies(dir: string): Promise<readonly Loan[]> {
    const ignored = await this.git.run(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
    return ignored
      .split('\0')
      .map((name) => name.replace(/\/$/u, ''))
      .filter((name) => DEPENDENCIES.has(path.basename(name)))
      .flatMap((name) => {
        const [from, to] = [path.join(this.options.repository, name), path.join(dir, name)];
        // Only where the workspace has the package as well. An empty directory is nothing to git.
        if (!statSync(from, { throwIfNoEntry: false })?.isDirectory() || !existsSync(path.dirname(to))) return [];
        mkdirSync(to, { recursive: true });
        return [{ from: realpathSync(from), to }];
      });
  }

  /** Enough of the repository for `git diff` and `git log`; its settings may hold access tokens. */
  private async surroundings(dir: string): Promise<Pick<Workspace, 'needs' | 'secrets' | 'lent'>> {
    const admin = await this.adminDir(dir);
    const common = path.dirname(path.dirname(admin));
    return {
      needs: [admin, ...['HEAD', 'objects', 'refs', 'packed-refs'].map((name) => path.join(common, name))],
      secrets: [path.join(common, 'config')],
      lent: await this.dependencies(dir),
    };
  }

  private async adminDir(dir: string): Promise<string> {
    const common = await this.git.run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const root = path.join(common, 'worktrees');
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const admin = path.join(root, name);
      try {
        if (readFileSync(path.join(admin, 'gitdir'), 'utf8').trim() === path.join(dir, '.git')) return admin;
      } catch {
        // Not a worktree entry, or one that is being removed.
      }
    }
    throw new Error(`${dir} is not a workspace of this repository`);
  }
}
