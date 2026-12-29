/**
 * Ultra runs as the web shows them. A run is read from its log with Ultra's own
 * replay and policy, and controlled with the functions the `alran ultra`
 * command uses. Nothing here decides anything about a run.
 */
import { existsSync, statSync } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';

import { onNetwork, within } from './paths.js';

import type { EngineEvent, EngineState, InboxMessage } from '@alran/ultra/engine';
import * as policy from '@alran/ultra/policy';

import type { NewRunBody, RunDetail, RunStep, RunSummary } from '../shared/protocol.js';

export interface RunRef {
  readonly runId: string;
  readonly project: string;
}

export interface RunRead {
  readonly run: RunRef;
  readonly events: readonly EngineEvent[];
  readonly engine: EngineState;
  readonly state: policy.RunState;
  readonly board: policy.Board;
}

/** What the CLI's `alran ultra` commands do, handed in by the CLI. */
export interface UltraControl {
  runsOf(cwd: string): readonly RunRef[];
  openRuns(): readonly RunRef[];
  read(run: RunRef): RunRead | undefined;
  isDriven(run: RunRef): boolean;
  holderPid(run: RunRef): number | undefined;
  start(
    cwd: string,
    options: { goal: string; budget?: string; worker?: string; planOnly?: boolean; ask: boolean },
  ): Promise<RunRef>;
  tell(run: RunRef, message: Omit<InboxMessage, 'id'>): Promise<void>;
  ask(run: RunRef, question: string): Promise<string>;
  resume(run: RunRef): Promise<void>;
  verify(run: RunRef): Promise<
    | {
        commit: string;
        proofs: readonly { ok: boolean; command: string; criterion?: string; reason?: string }[];
      }
    | undefined
  >;
}

export const STUCK_AFTER_MS = 10 * 60_000;

interface Running {
  key: string;
  startedAt: number;
  model?: string;
  role?: string;
  /** The step's model is the author's own: the review is not independent. */
  selfReview?: boolean;
}

/** Steps that have been started and have no result yet. */
export function runningSteps(events: readonly EngineEvent[]): Running[] {
  const running = new Map<string, Running>();
  for (const event of events) {
    if (event.type === 'effect.intent') {
      running.set(event.action.key, {
        key: event.action.key,
        startedAt: event.at,
        ...(event.model
          ? { model: event.model.model, role: event.model.role, ...(event.model.selfReview === true ? { selfReview: true } : {}) }
          : {}),
      });
    } else if (event.type === 'effect.result' || event.type === 'effect.lost') {
      running.delete(event.key);
    } else if (event.type === 'run.finished') {
      running.clear();
    }
  }
  return [...running.values()];
}

export function costsByRole(events: readonly EngineEvent[]): RunDetail['costs'] {
  const who = new Map<string, { role: string; model: string }>();
  const totals = new Map<string, RunDetail['costs'][number]>();
  for (const event of events) {
    if (event.type === 'effect.intent' && event.model) {
      who.set(event.action.key, { role: event.model.role, model: event.model.model });
    } else if (event.type === 'effect.result' || event.type === 'effect.lost') {
      const by = who.get(event.key);
      if (!by) continue;
      const id = `${by.role}\0${by.model}`;
      const total = totals.get(id) ?? { ...by, usd: 0, tokens: 0, requests: 0 };
      total.usd += event.usage.usd;
      total.tokens += event.usage.tokens;
      total.requests += event.usage.requests;
      totals.set(id, total);
    }
  }
  return [...totals.values()].sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
}

export function summarize(read: RunRead, driven: boolean, now: number): RunSummary {
  const { board, engine, events, state, run } = read;
  const last = events.at(-1)?.at ?? engine.createdAt;
  return {
    runId: run.runId,
    project: run.project,
    title: board.title,
    goal: state.input.goal,
    status: board.status,
    proven: board.proven,
    total: board.total,
    usd: board.usd,
    limitUsd: board.limitUsd,
    elapsedMs: board.elapsedMs,
    createdAt: engine.createdAt,
    driven,
    stuck: board.status === 'running' && now - last >= STUCK_AFTER_MS,
  };
}

export function detail(read: RunRead, driven: boolean, now: number): RunDetail {
  const { board, engine, events, state } = read;
  const summary = summarize(read, driven, now);
  const lastEvent = events.at(-1)?.at ?? engine.createdAt;
  const steps = engine.finished
    ? []
    : runningSteps(events).map((step): RunStep => {
        const said = policy.describe(step.key, true) ?? step.key;
        return {
          key: step.key,
          label: step.selfReview === true ? policy.selfReviewLabel(step.key, said) : said,
          ...(step.model ? { model: step.model } : {}),
          ...(step.role ? { role: step.role } : {}),
          startedAt: step.startedAt,
          stuck: now - Math.max(step.startedAt, lastEvent) >= STUCK_AFTER_MS,
        };
      });
  const contract =
    policy.agreed(state) ?? (state.contract.at === 'ready' ? state.contract.contract : undefined);
  const standing = new Map(policy.standing(state).map((entry) => [entry.criterion.id, entry.state]));
  const passing = new Set(state.tree?.passing ?? []);
  const asked = state.contract.at === 'ready' ? state.contract.contract.questions : [];
  const delivered = state.delivered;
  return {
    ...summary,
    now: [...board.now],
    proof: [...board.proof],
    next: [...board.next],
    you: [...board.you],
    criteria: (contract?.criteria ?? []).map((criterion) => ({
      id: criterion.id,
      text: criterion.text,
      priority: criterion.priority,
      proof: criterion.proof,
      state: standing.get(criterion.id) ?? 'open',
    })),
    parts: (state.tree?.leaves ?? []).map((node) => ({
      id: node.task.id,
      goal: node.task.goal,
      state: node.state.at,
      attempts:
        node.state.at === 'building'
          ? node.state.leaf.attempts.length
          : node.past.reduce((sum, leaf) => sum + leaf.attempts.length, 0),
      ...('reason' in node.state ? { reason: node.state.reason } : {}),
    })),
    checks: state.judge.checks.map((check) => ({
      id: check.id,
      criterion: check.criterion,
      command: check.command,
      passing: passing.has(check.id),
    })),
    steps,
    log: events.flatMap((event) => policy.tell(event)).slice(-400),
    costs: costsByRole(events),
    asks: state.asks.map(({ question, answer }) => ({ question, ...(answer ? { answer } : {}) })),
    questions: asked.map(({ id, question, options, preset }) => ({
      id,
      question,
      options: [...options],
      preset,
    })),
    report: policy.report(state, engine),
    ...(delivered
      ? {
          result: {
            branch: delivered.branch,
            commit: delivered.commit,
            base: state.input.base,
            ...(delivered.error ? { error: delivered.error } : {}),
          },
        }
      : {}),
  };
}

/** Where a workspace keeps its runs: the top of the repository it belongs to. */
export function projectRoot(cwd: string): string {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return path.resolve(cwd);
  }
}

const exists = (file: string, ms = 2_000): Promise<boolean> =>
  within(access(file), ms).then(
    () => true,
    () => false,
  );

export class Runs {
  constructor(
    private readonly control: UltraControl,
    private readonly projects: () => readonly string[],
  ) {}

  /** Folders already looked at, and those among them that keep runs. */
  private readonly looked = new Set<string>();
  private readonly withRuns = new Set<string>();
  private readonly answering = new Set<string>();
  private readonly reads = new Map<string, { stamp: string; read: RunRead | undefined }>();

  /**
   * Looks for runs in folders not seen before, without ever blocking. Folders on a
   * network mount are not searched; a run that is open there is shown while the
   * folder answers.
   */
  async discover(folders: Iterable<string>): Promise<void> {
    for (const folder of folders) {
      if (this.looked.has(folder) || onNetwork(folder)) continue;
      this.looked.add(folder);
      for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
        if (await exists(path.join(dir, '.alran', 'ultra'))) this.withRuns.add(dir);
        else if (dir !== path.dirname(dir) && !(await exists(path.join(dir, '.git')))) continue;
        break;
      }
    }
    for (const run of this.control.openRuns()) {
      if (!onNetwork(run.project)) continue;
      if (await exists(run.project, 1_000)) this.answering.add(run.project);
      else this.answering.delete(run.project);
    }
  }

  private refs(): RunRef[] {
    const found = new Map<string, RunRef>();
    const local = [...this.projects(), ...this.withRuns].filter((folder) => !onNetwork(folder));
    for (const root of new Set(local.map(projectRoot))) {
      for (const run of this.control.runsOf(root)) found.set(run.runId, run);
    }
    for (const run of this.control.openRuns()) {
      if (!onNetwork(run.project) || this.answering.has(run.project)) found.set(run.runId, run);
    }
    return [...found.values()];
  }

  /** Replaying a log costs time, so it happens again only when the log has grown. */
  private safeRead(run: RunRef): RunRead | undefined {
    let stamp = '';
    try {
      const info = statSync(path.join(run.project, '.alran', 'ultra', run.runId, 'events.jsonl'));
      stamp = `${info.mtimeMs}:${info.size}`;
    } catch {
      // No such file: read it anew each time.
    }
    const cached = this.reads.get(run.runId);
    if (stamp && cached?.stamp === stamp) return cached.read;
    let read: RunRead | undefined;
    try {
      read = this.control.read(run);
    } catch {
      // A log this version cannot replay is left out, not guessed at.
      read = undefined;
    }
    if (stamp) this.reads.set(run.runId, { stamp, read });
    return read;
  }

  list(now = Date.now()): RunSummary[] {
    return this.refs()
      .flatMap((run) => {
        const read = this.safeRead(run);
        return read ? [summarize(read, this.control.isDriven(run), now)] : [];
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  find(runId: string): RunRef | undefined {
    return this.refs().find((run) => run.runId === runId);
  }

  detail(runId: string, now = Date.now()): RunDetail | undefined {
    const run = this.find(runId);
    const read = run && this.safeRead(run);
    return run && read ? detail(read, this.control.isDriven(run), now) : undefined;
  }

  /** Process ids that drive runs, for the list of processes. */
  holders(): Map<number, { title: string; project: string }> {
    const holders = new Map<number, { title: string; project: string }>();
    for (const run of this.control.openRuns()) {
      const pid = this.control.holderPid(run);
      const read = pid ? this.safeRead(run) : undefined;
      if (pid && read) holders.set(pid, { title: read.board.title, project: run.project });
    }
    return holders;
  }

  async start(body: NewRunBody): Promise<RunRef> {
    return this.control.start(body.cwd, {
      goal: body.goal,
      ...(body.budget ? { budget: body.budget } : {}),
      ...(body.worker ? { worker: body.worker } : {}),
      ...(body.planOnly ? { planOnly: true } : {}),
      ask: true,
    });
  }

  private over(run: RunRef): boolean {
    return this.safeRead(run)?.engine.finished !== undefined;
  }

  async command(
    runId: string,
    command: string,
    body: { text?: string; answers?: Record<string, string> },
  ): Promise<{ answer?: string; verify?: string[] }> {
    const run = this.find(runId);
    if (!run) throw new Error(`There is no run "${runId}".`);
    const text = body.text?.trim() ?? '';
    if ((command === 'pause' || command === 'stop') && this.over(run)) {
      throw new Error('This run is over already.');
    }
    switch (command) {
      case 'ask':
        if (!text) throw new Error('Ask a question first.');
        return { answer: await this.control.ask(run, text) };
      case 'steer':
        if (!text) throw new Error('Say what should change.');
        await this.control.tell(run, { kind: 'steer', body: text });
        return {};
      case 'pause':
      case 'stop':
        await this.control.tell(run, { kind: command });
        return {};
      case 'resume':
        await this.control.resume(run);
        return {};
      case 'answer':
        await this.control.tell(run, { kind: 'answer', body: body.answers ?? {} });
        return {};
      case 'verify': {
        const found = await this.control.verify(run);
        if (!found) throw new Error('This run has no result yet, so there is nothing to verify.');
        return {
          verify: [
            ...found.proofs.map(
              (proof) =>
                `${proof.ok ? 'holds' : 'FAILS'}  ${proof.criterion ? `${proof.criterion}  ` : ''}${proof.command}${proof.ok ? '' : ` (${proof.reason ?? 'failed'})`}`,
            ),
            `${String(found.proofs.filter(({ ok }) => ok).length)} of ${String(found.proofs.length)} proofs hold for commit ${found.commit.slice(0, 12)}.`,
          ],
        };
      }
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  }
}
