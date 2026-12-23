/** The hands of a leaf: a worker in its workspace, a reader and a check in throwaway copies. */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CommandResult, CommandSpec, EffectContext, EffectReport, Executor, Workspace, Workspaces } from '../engine/index.js';
import {
  excerpt,
  guardChange,
  JUDGE_DIR,
  parseHandoff,
  type AuthorInput,
  type AwaitInput,
  type CheckInput,
  type CheckReport,
  type CheckResult,
  type CombineInput,
  type DeliverInput,
  type LookInput,
  type ProofCommand,
  type WorkInput,
  type WorkReport,
} from '../policy/index.js';
import { agentReport, cleanEnv, type AgentJob, type AgentResult } from './agent-host.js';
import { changeOf, diffOf, MAX_DIFF } from './change.js';
import type { Git } from './git.js';
import { Integrator } from './integrator.js';
import { readTail } from './processes.js';
import { boxed } from './sandbox.js';
import { UnusableWorkspace } from './worktrees.js';

export interface LeafExecutorOptions {
  readonly workspaces: Workspaces;
  readonly git: Git;
  /** Command of a host process: takes an `AgentJob` on stdin, prints an `AgentResult`. */
  readonly host: readonly string[];
  /** Where the judge's files are kept, one directory per version. No agent sees it from inside. */
  readonly judges?: string;
  /** More directories of this run that agents must not see. */
  readonly hidden?: readonly string[];
  readonly network?: boolean;
  readonly workMs?: number;
  readonly lookMs?: number;
  readonly checkMs?: number;
  readonly maxSteps?: number;
}

const MINUTE = 60_000;
/** The part of a diff that fits into a prompt; the reader can look at the rest itself. */
const SHOWN_DIFF = 60_000;

export function leafExecutors(options: LeafExecutorOptions): Record<'work' | 'look' | 'check' | 'author' | 'combine' | 'deliver' | 'await', Executor> {
  const { workspaces, git } = options;
  const hidden = [...(options.hidden ?? []), ...(options.judges ? [options.judges] : [])];

  /** Lays the files of a judge into a workspace; a builder gets only the open ones. */
  const layJudge = (dir: string, name: string | undefined, part = ''): void => {
    const target = path.join(dir, JUDGE_DIR);
    // Whatever is in this place was not put there by the judge.
    rmSync(target, { recursive: true, force: true });
    if (!name || !options.judges) return;
    const source = path.join(options.judges, name, part);
    if (existsSync(source)) cpSync(source, path.join(target, part), { recursive: true });
  };

  const agent = (context: EffectContext, workspace: Workspace, input: Pick<AgentJob, 'system' | 'prompt' | 'access'>): CommandSpec => {
    if (!context.model) throw new Error(`${context.key} needs a model`);
    const timeoutMs = (input.access === 'write' ? options.workMs : options.lookMs) ?? 30 * MINUTE;
    const job: AgentJob = {
      ...input,
      dir: workspace.dir,
      model: context.model,
      ...(context.cap ? { cap: context.cap } : {}),
      timeoutMs,
      maxSteps: options.maxSteps ?? 80,
      hidden,
      readable: workspace.needs ?? [],
      masked: workspace.secrets ?? [],
      lent: workspace.lent ?? [],
      ...(options.network ? { network: true } : {}),
    };
    return {
      name: `${context.key}#${String(context.run)}`,
      argv: options.host,
      stdin: JSON.stringify(job),
      // The host ends the agent by itself; this is for a host that hangs.
      timeoutMs: timeoutMs + 3 * MINUTE,
      signal: context.signal,
    };
  };

  /** An answer from the agent, or a report that says why there is none. */
  const answer = (result: CommandResult): EffectReport | { readonly agent: AgentResult } => {
    if (result.cancelled) return { outcome: { status: 'cancelled' } };
    try {
      const given = JSON.parse(readFileSync(result.stdoutPath, 'utf8')) as AgentResult;
      const report = agentReport(given);
      return report.outcome.status === 'ok' ? { agent: given } : report;
    } catch {
      const why = result.timedOut ? 'it ran out of time' : excerpt(readTail(result.stderrPath), 10);
      return { outcome: { status: 'failed', error: `the agent process gave no result: ${why}` } };
    }
  };

  const worked = async (input: WorkInput, workspace: Workspace, result: CommandResult): Promise<EffectReport> => {
    const got = answer(result);
    if (!('agent' in got)) return got;
    const { agent: given } = got;
    // A workspace that survived a rate limit may be older than the commit asked for now.
    const base = input.ref === input.base ? workspace.base : input.base;
    const report = (rest: Pick<WorkReport, 'commit' | 'files' | 'violations' | 'hints'>): EffectReport => ({
      usage: given.usage,
      outcome: {
        status: 'ok',
        value: { ...rest, base, end: given.end as WorkReport['end'], handoff: parseHandoff(given.text) } satisfies WorkReport,
      },
    });
    let commit: string;
    try {
      layJudge(workspace.dir, undefined);
      ({ commit } = await workspaces.snapshot(workspace, `ultra: ${input.workspace}`));
    } catch (error) {
      if (!(error instanceof UnusableWorkspace)) throw error;
      return report({ commit: input.ref, files: [], hints: [], violations: [{ rule: 'scope', detail: error.message }] });
    }
    const change = await changeOf(git, base, commit);
    if (change.diff.length > MAX_DIFF) {
      const detail = 'the change is larger than 4 MB; build output and downloads do not belong into the result';
      return report({ commit, files: change.files.slice(0, 100), hints: [], violations: [{ rule: 'scope', detail }] });
    }
    return report({ commit, files: change.files, ...guardChange(change, input.rules) });
  };

  const work: Executor = {
    async start(context) {
      const input = context.input as WorkInput;
      // After a rate limit or a crash the half-done work is still there. It has been paid for.
      const kept = input.continue || context.run > 1 ? await workspaces.open(input.workspace) : undefined;
      const workspace = kept ?? (await workspaces.create({ id: input.workspace, ref: input.ref }));
      layJudge(workspace.dir, input.judge, 'open');
      return worked(input, workspace, await workspaces.run(workspace, agent(context, workspace, { ...pick(input), access: 'write' })));
    },
    async recover(context) {
      const input = context.input as WorkInput;
      const workspace = await workspaces.open(input.workspace);
      if (!workspace) return { lost: true };
      const result = await workspaces.reattach(agent(context, workspace, { ...pick(input), access: 'write' }));
      return result ? worked(input, workspace, result) : { lost: true };
    },
  };

  const looked = (result: CommandResult): EffectReport => {
    const got = answer(result);
    return 'agent' in got ? { usage: got.agent.usage, outcome: { status: 'ok', value: got.agent.text } } : got;
  };

  const look: Executor = {
    async start(context) {
      const input = context.input as LookInput;
      const id = `copy/${context.key}`;
      const workspace = await workspaces.create({ id, ref: input.commit });
      layJudge(workspace.dir, input.judge);
      const diff = input.since ? await diffOf(git, input.since, input.commit) : '';
      const shown = diff.length > SHOWN_DIFF
        ? `${diff.slice(0, SHOWN_DIFF)}\n[cut here; see the rest with: git diff ${input.since!} ${input.commit}]`
        : diff;
      const prompt = diff ? `${input.prompt}\n\n## The change\n<diff>\n${shown.replaceAll('</diff', '< /diff')}\n</diff>` : input.prompt;
      const report = looked(await workspaces.run(workspace, agent(context, workspace, { system: input.system, prompt, access: 'scratch' })));
      await workspaces.destroy(id);
      return report;
    },
    async recover(context) {
      const id = `copy/${context.key}`;
      const workspace = await workspaces.open(id);
      if (!workspace) return { lost: true };
      const result = await workspaces.reattach(agent(context, workspace, { system: '', prompt: '', access: 'scratch' }));
      await workspaces.destroy(id);
      return result ? looked(result) : { lost: true };
    },
  };

  const written = (input: AuthorInput, workspace: Workspace, result: CommandResult): EffectReport => {
    const report = looked(result);
    const source = path.join(workspace.dir, JUDGE_DIR);
    if (report.outcome.status !== 'ok' || !options.judges || !existsSync(source)) return report;
    const target = path.join(options.judges, input.judge);
    mkdirSync(options.judges, { recursive: true });
    rmSync(`${target}.new`, { recursive: true, force: true });
    // Links could lead out of the workspace when somebody else follows them.
    cpSync(source, `${target}.new`, { recursive: true, filter: (from) => !lstatSync(from).isSymbolicLink() });
    rmSync(target, { recursive: true, force: true });
    renameSync(`${target}.new`, target);
    return report;
  };

  /** Writes the judge's files. What else it leaves in its copy is thrown away. */
  const author: Executor = {
    async start(context) {
      const input = context.input as AuthorInput;
      const id = `copy/${context.key}`;
      const workspace = await workspaces.create({ id, ref: input.commit });
      // Files of an earlier attempt at the same version are better than those of the version before.
      layJudge(workspace.dir, options.judges && existsSync(path.join(options.judges, input.judge)) ? input.judge : input.from);
      const report = written(input, workspace, await workspaces.run(workspace, agent(context, workspace, { ...pick(input), access: 'write' })));
      await workspaces.destroy(id);
      return report;
    },
    async recover(context) {
      const input = context.input as AuthorInput;
      const id = `copy/${context.key}`;
      const workspace = await workspaces.open(id);
      if (!workspace) return { lost: true };
      const result = await workspaces.reattach(agent(context, workspace, { ...pick(input), access: 'write' }));
      const report = result ? written(input, workspace, result) : { lost: true as const };
      await workspaces.destroy(id);
      return report;
    },
  };

  const checkSpec = (context: EffectContext, { id, command, timeoutMs }: ProofCommand, { dir, needs, secrets, lent }: Omit<Workspace, 'id' | 'base'>): CommandSpec => ({
    name: `${context.key}/${id}#${String(context.run)}`,
    argv: boxed(['/bin/sh', '-c', command], {
      cwd: dir,
      home: homedir(),
      path: process.env.PATH ?? '',
      writable: [dir],
      readable: needs ?? [],
      masked: secrets ?? [],
      lent: lent ?? [],
      hidden,
      ...(options.network ? { network: true } : {}),
    }),
    env: cleanEnv(process.env),
    timeoutMs: timeoutMs ?? options.checkMs ?? 15 * MINUTE,
    signal: context.signal,
  });

  const check: Executor = {
    async start(context) {
      const input = context.input as CheckInput;
      const id = `copy/${context.key}`;
      let workspace: Workspace;
      try {
        workspace = await workspaces.create({ id, ref: input.commit });
      } catch (error) {
        return { outcome: { status: 'failed', error: excerpt((error as Error).message, 20) } };
      }
      const results: CheckResult[] = (input.quotes ?? []).map((quote) => findQuote(workspace.dir, quote));
      layJudge(workspace.dir, input.judge);
      for (const proof of input.commands) {
        const spec = checkSpec(context, proof, workspace);
        const result = await workspaces.run(workspace, spec);
        if (result.cancelled) {
          await workspaces.destroy(id);
          return { outcome: { status: 'cancelled' } };
        }
        results.push(decide(proof, result, spec.timeoutMs));
      }
      await workspaces.destroy(id);
      return { outcome: { status: 'ok', value: { results } satisfies CheckReport } };
    },
    async recover(context) {
      // Checking again is cheap and harmless, but two at once would disturb each other.
      const signal = AbortSignal.abort();
      for (const proof of (context.input as CheckInput).commands) {
        await workspaces.reattach({ ...checkSpec(context, proof, { dir: '/' }), signal });
      }
      return { lost: true };
    },
  };

  /** Only makes objects that nothing refers to, so doing it twice is harmless. */
  const integrator = new Integrator(git.cwd);
  const combine: Executor = {
    async start({ input }) {
      const { head, commit, message } = input as CombineInput;
      return { outcome: { status: 'ok', value: await integrator.combine(head, commit, message) } };
    },
  };

  /** Hands the result over as a branch. It never moves a branch that is already there. */
  const deliver: Executor = {
    async start({ input }) {
      const { commit, branch: name } = input as DeliverInput;
      let error = '';
      for (let n = 1; n <= 9; n += 1) {
        const branch = n === 1 ? name : `${name}-${String(n)}`;
        const ref = `refs/heads/${branch}`;
        const there = (await git.try(['rev-parse', '--verify', '--quiet', ref])).stdout.trim();
        const done = { outcome: { status: 'ok' as const, value: { commit, branch } } };
        if (there === commit) return done;
        // An earlier result of this run moves on. Commits or a checkout of the user stay as they are.
        if (there !== '') {
          const ours = (await git.try(['merge-base', '--is-ancestor', there, commit])).code === 0;
          const used = (await git.try(['worktree', 'list', '--porcelain'])).stdout.split('\n').includes(`branch ${ref}`);
          if (!ours || used) continue;
        }
        const made = await git.try(['update-ref', ref, commit, there === '' ? '0'.repeat(commit.length) : there]);
        if (made.code === 0) return done;
        error = excerpt(made.stderr, 5);
        if (there === '') break;
      }
      return { outcome: { status: 'failed', error: error || `the names ${name} to ${name}-9 are all taken` } };
    },
  };
  /** The user's own command, so it runs like in their terminal: in the project, with network. */
  const awaiting: Executor = {
    async start({ input, signal }) {
      const { command, everyMs } = input as AwaitInput;
      while (!signal.aborted) {
        const code = await new Promise<number | null>((resolve) => {
          const child = spawn('/bin/sh', ['-c', command], { cwd: git.cwd, stdio: 'ignore', timeout: Math.max(everyMs, MINUTE), signal });
          child.once('error', () => resolve(null));
          child.once('close', resolve);
        });
        if (code === 0) return { outcome: { status: 'ok', value: { commit: await git.run(['rev-parse', '--verify', 'HEAD^{commit}']) } } };
        await sleep(everyMs, undefined, { signal }).catch(() => {});
      }
      return { outcome: { status: 'cancelled' } };
    },
  };
  return { work, look, check, author, combine, deliver, await: awaiting };
}

const pick = ({ system, prompt }: Pick<WorkInput, 'system' | 'prompt'>): Pick<AgentJob, 'system' | 'prompt'> => ({ system, prompt });

function decide({ id, expect }: ProofCommand, result: CommandResult, timeoutMs: number): CheckResult {
  const output = `${readTail(result.stdoutPath, 1_000_000)}\n${readTail(result.stderrPath, 200_000)}`;
  const matches = expect === undefined || contains(output, expect);
  const reason = result.timedOut
    ? `no result after ${String(Math.round(timeoutMs / 1_000))} s`
    : result.code !== 0
      ? `exit code ${String(result.code ?? 'unknown')}`
      : matches ? 'passed' : `the output has no match of /${expect!}/`;
  return { id, ok: result.code === 0 && matches, reason, excerpt: excerpt(output), log: path.dirname(result.stdoutPath) };
}

function contains(output: string, pattern: string): boolean {
  try {
    // Output ends with a newline: without `m`, `^42$` would never match.
    return new RegExp(pattern, 'mu').test(output);
  } catch {
    return output.includes(pattern);
  }
}

function findQuote(dir: string, { id, file, quote }: { id: string; file: string; quote: string }): CheckResult {
  const flat = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim();
  let ok = false;
  try {
    const real = realpathSync(path.resolve(dir, file));
    ok = real.startsWith(`${dir}${path.sep}`) && flat(readFileSync(real, 'utf8')).includes(flat(quote));
  } catch {
    // No such file, so no such text.
  }
  return { id, ok, reason: ok ? 'the text is there' : 'the text is not in this file', excerpt: '' };
}
