/** Repeats the proof of a run on a clean copy of its result. No model, and no trust in the log. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { replay } from '../engine/index.js';
import { repeatable, runPolicy, type CheckReport, type ProofCommand } from '../policy/index.js';
import { readLog } from './file-log.js';
import { Git } from './git.js';
import { leafExecutors } from './leaf-executors.js';
import { Processes } from './processes.js';
import { runDir, type KnownRun } from './run-dir.js';
import { Worktrees } from './worktrees.js';

export interface Verified {
  readonly commit: string;
  readonly proofs: readonly (ProofCommand & { readonly ok: boolean; readonly reason: string; readonly excerpt: string })[];
}

/** `undefined`: the run has no result yet, so there is nothing to repeat. */
export async function verify({ project, runId, signal = new AbortController().signal }: KnownRun & { readonly signal?: AbortSignal }): Promise<Verified | undefined> {
  const paths = runDir(project, runId);
  const state = replay(runPolicy, readLog(paths.events)).policy;
  const input = state && repeatable(state);
  if (!input) return undefined;
  // Its own directory, so that a run that is still working is not disturbed.
  const root = mkdtempSync(path.join(tmpdir(), 'alran-ultra-verify-'));
  const workspaces = new Worktrees({ repository: project, root: path.join(root, 'work'), processes: new Processes(path.join(root, 'effects')) });
  try {
    const { check } = leafExecutors({ workspaces, git: new Git(project), host: [], judges: path.join(paths.root, 'judges'), hidden: [paths.root] });
    const report = await check.start({ key: 'verify', input, run: 1, signal });
    if (!('outcome' in report) || report.outcome.status !== 'ok') {
      throw new Error('outcome' in report && report.outcome.status === 'failed' ? report.outcome.error : 'the check was interrupted');
    }
    const { results } = report.outcome.value as CheckReport;
    return {
      commit: input.commit,
      proofs: input.commands.map((command) => ({ ...command, ...(results.find(({ id }) => id === command.id) ?? { ok: false, reason: 'no result', excerpt: '' }) })),
    };
  } finally {
    await workspaces.clear();
    rmSync(root, { recursive: true, force: true });
  }
}
