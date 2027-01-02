/**
 * One leaf from task to proven commit.
 *
 * A pure state machine: work, rules, examination, and on failure the ladder,
 * bounded by the streak of attempts that turn no machine sub-check green.
 * Nothing a worker says moves it forward.
 */

import type { Action, Decision, PolicyEvent, Usage } from '../engine/index.js';
import { examActions, NEW_EXAM, reduceExam, type Exam, type LookInput, type Subject } from './exam.js';
import { failure, nextMove, type Failure, type Move } from './ladder.js';
import { lastObject } from './parse.js';
import { ARBITER, disputePrompt, WORKER, workPrompt, type Angle } from './prompts.js';
import type { CheckResult, Handoff, LeafSpec, ProofCommand, WorkReport } from './types.js';

export interface WorkInput {
  readonly workspace: string;
  /** `true`: go on in the workspace as it is, if it is still there. */
  readonly continue: boolean;
  /** Commit to start from. */
  readonly ref: string;
  /** Commit the whole change of the leaf is measured against. Equal to `ref` for a fresh start. */
  readonly base: string;
  /** Lay the open checks of this judge into the workspace, for the worker to run. */
  readonly judge?: string;
  readonly system: string;
  readonly prompt: string;
  readonly rules: Pick<LeafSpec, 'scope' | 'within' | 'forbidden' | 'mayChangeTests' | 'tests'>;
}

export interface Attempt {
  readonly n: number;
  readonly move: Move;
  readonly model?: string;
  readonly commit?: string;
  readonly files?: readonly string[];
  readonly hints?: readonly string[];
  readonly handoff?: Handoff;
  readonly failure?: Failure;
}

type Stage =
  | { readonly at: 'work' }
  /** `round` grows when a check was corrected and the same commit is examined again. */
  | { readonly at: 'exam'; readonly round: number; readonly exam: Exam }
  /** The same checks stay red. Before more work goes in: are they right? `green` carries the examined attempt's progress into a give-up. */
  | { readonly at: 'dispute'; readonly round: number; readonly tries: number; readonly red: readonly CheckResult[]; readonly green: boolean; readonly failure: Failure }
  /** An arbiter found a check that is wrong. Its owner has to correct it. */
  | { readonly at: 'waiting'; readonly round: number; readonly wrong: readonly WrongCheck[] }
  | { readonly at: 'proven' }
  | { readonly at: 'stuck'; readonly reason: string };

export interface WrongCheck {
  readonly id: string;
  readonly reason: string;
}

export interface LeafState {
  readonly spec: LeafSpec;
  /** A fresh start begins here, and the change is measured against it. */
  readonly base: string;
  /** Oldest first; the last one is under way or decided. */
  readonly attempts: readonly Attempt[];
  /** Attempts in a row that turned no machine sub-check green. */
  readonly stalls: number;
  readonly stage: Stage;
  /** Checks an arbiter has already looked at. */
  readonly settled: readonly string[];
  readonly remarks: readonly string[];
  readonly evidence: Exam['evidence'];
}

export interface Estimates {
  readonly work: Usage;
  readonly look: Usage;
}

/** An arbiter that gives no usable answer is replaced this often. */
const DISPUTE_TRIES = 2;
/** One commit is examined at most this often with corrected checks. */
const ROUNDS = 3;
/**
 * Attempts in a row that turn no machine sub-check green. The shortest full run of
 * the ladder is this long, so a leaf that repeats one failure ends the same way as
 * before; a leaf that fails differently every time no longer burns the rest of the
 * ladder on a task that is not moving.
 */
const STALLS = 4;

export function startLeaf(spec: LeafSpec, base: string): LeafState {
  return { spec, base, attempts: [{ n: 1, move: 'first' }], stalls: 0, stage: { at: 'work' }, settled: [], remarks: [], evidence: [] };
}

const current = (leaf: LeafState): Attempt => leaf.attempts.at(-1)!;

export function provenCommit(leaf: LeafState): string | undefined {
  return leaf.stage.at === 'proven' ? current(leaf).commit : undefined;
}

/** Models that wrote code for this leaf. */
export function authorsOf(leaf: LeafState): readonly string[] {
  return [...new Set(leaf.attempts.flatMap(({ model }) => (model ? [model] : [])))];
}

/** Risky or suspicious work is looked at from more sides. */
function angles(leaf: LeafState): readonly Angle[] {
  const { risk, unreviewed } = leaf.spec;
  if (unreviewed) return [];
  if (risk === 'high') return ['diff', 'behaviour'];
  return risk === 'normal' || (current(leaf).hints?.length ?? 0) > 0 ? ['diff'] : [];
}

function subject(leaf: LeafState, round: number): Subject {
  const { spec, base } = leaf;
  const { n, commit, hints, model } = current(leaf);
  return {
    id: `${spec.id}/${String(n)}${round === 1 ? '' : `.${String(round)}`}`,
    brief: spec,
    commit: commit ?? base,
    base,
    proof: spec.proof,
    ...(spec.judge ? { judge: spec.judge } : {}),
    angles: angles(leaf),
    hints: hints ?? [],
    authors: model ? [model] : [],
  };
}

export function leafActions(leaf: LeafState, estimates: Estimates): readonly Action[] {
  const { spec, base, stage } = leaf;
  const attempt = current(leaf);
  switch (stage.at) {
    case 'work': {
      const before = leaf.attempts.slice(0, -1);
      const repair = attempt.move === 'repair';
      // A workspace belongs to one start and the repairs that follow it.
      const first = leaf.attempts.findLast(({ move }) => move !== 'repair')!;
      const input: WorkInput = {
        workspace: `${spec.id}/${String(first.n)}`,
        continue: repair,
        ref: repair ? (before.findLast((entry) => entry.commit)?.commit ?? base) : base,
        base,
        ...(spec.judge ? { judge: spec.judge } : {}),
        system: WORKER,
        prompt: workPrompt(spec, base, before, attempt.move),
        rules: {
          scope: spec.scope,
          forbidden: spec.forbidden,
          ...(spec.within ? { within: spec.within } : {}),
          ...(spec.mayChangeTests ? { mayChangeTests: true } : {}),
          ...(spec.tests ? { tests: spec.tests } : {}),
        },
      };
      return [{
        key: `${spec.id}/${String(attempt.n)}/work`,
        kind: 'work',
        slot: 'agent',
        input,
        model: {
          role: 'worker',
          purpose: 'build',
          estimate: estimates.work,
          ...(attempt.move === 'switch' ? { avoid: authorsOf(leaf) } : {}),
        },
      }];
    }
    case 'exam':
      return examActions(stage.exam, subject(leaf, stage.round), estimates.look);
    case 'dispute': {
      const about = subject(leaf, stage.round);
      const input: LookInput = {
        commit: about.commit,
        ...(spec.judge ? { judge: spec.judge } : {}),
        system: ARBITER,
        prompt: disputePrompt(spec, spec.proof.filter(({ id }) => stage.red.some((red) => red.id === id)), stage.red),
      };
      return [{
        key: `${about.id}/dispute-${String(stage.tries + 1)}`,
        kind: 'look',
        slot: 'agent',
        input,
        model: { role: 'arbiter', purpose: 'prove', estimate: estimates.look, avoid: about.authors },
      }];
    }
    default:
      return [];
  }
}

export type Settled = Extract<PolicyEvent, { type: 'settled' }>;

/** Takes the result of one of this leaf's actions; anything else changes nothing. */
export function reduceLeaf(leaf: LeafState, { action, outcome, model }: Settled): LeafState {
  const { stage, spec } = leaf;
  if (outcome.status === 'cancelled') return leaf;

  if (stage.at === 'work') {
    if (action.key !== `${spec.id}/${String(current(leaf).n)}/work`) return leaf;
    const known = update(leaf, model ? { model } : {});
    if (outcome.status === 'failed') return fail(known, failure('agent', `The worker broke off: ${outcome.error}`), false);
    const { commit, base, files, hints, handoff, violations } = outcome.value as WorkReport;
    const done = { ...update(known, { commit, files, hints, handoff }), base };
    if (violations.length > 0) {
      const text = violations.map(({ file, detail }) => (file ? `${file}: ${detail}` : detail)).join('\n');
      return fail(done, failure('rule', `${text}\nThis is refused no matter how good the rest is. Undo it.`, text), false);
    }
    return { ...done, stage: { at: 'exam', round: 1, exam: NEW_EXAM } };
  }
  if (stage.at !== 'exam' && stage.at !== 'dispute') return leaf;

  const about = subject(leaf, stage.round);
  if (!action.key.startsWith(`${about.id}/`)) return leaf;
  const step = action.key.slice(about.id.length + 1);

  if (stage.at === 'exam') {
    const exam = reduceExam(stage.exam, about, step, outcome);
    const result = exam.stage;
    if (result.at !== 'passed' && result.at !== 'failed' && result.at !== 'unjudged') {
      return { ...leaf, stage: { ...stage, exam } };
    }
    const noted = { ...leaf, remarks: [...leaf.remarks, ...exam.remarks], evidence: exam.evidence };
    if (result.at === 'passed') return { ...noted, stage: { at: 'proven' } };
    // The checks pass and reviewers still object after several rounds: more rounds
    // rarely end that. The work is taken, and what is open is said out loud.
    const rejected = leaf.attempts.filter((attempt) => attempt.failure?.kind === 'review').length;
    if (result.at === 'failed' && result.failure.kind === 'review' && rejected >= REVIEW_ROUNDS) {
      const open = `Accepted with open review findings: ${result.failure.text.split('\n')[0]!}`;
      return { ...noted, remarks: [...noted.remarks, open], stage: { at: 'proven' } };
    }
    if (result.at === 'unjudged') return { ...noted, stage: { at: 'stuck', reason: result.reason } };
    // Two workers, or one worker twice, fail at the same check of the judge. It
    // may be the check: judges make mistakes too.
    const red = result.red.filter(({ id }) => spec.proof.some((proof) => proof.id === id && proof.judged) && !leaf.settled.includes(id));
    const again = leaf.attempts.some((attempt) => attempt.failure?.signature === result.failure.signature);
    if (again && red.length > 0 && stage.round < ROUNDS) {
      return { ...noted, stage: { at: 'dispute', round: stage.round, tries: 0, red, green: exam.results.some(({ ok }) => ok), failure: result.failure } };
    }
    // A green check is progress, even when others stay red; a review failure
    // follows all-green checks, so it never counts against the streak.
    return fail(noted, result.failure, exam.results.some(({ ok }) => ok));
  }

  if (step !== `dispute-${String(stage.tries + 1)}`) return leaf;
  const wrong = outcome.status === 'ok' ? parseDispute(String(outcome.value), stage.red) : undefined;
  if (!wrong && stage.tries + 1 < DISPUTE_TRIES) return { ...leaf, stage: { ...stage, tries: stage.tries + 1 } };
  const settled = { ...leaf, settled: [...leaf.settled, ...stage.red.map(({ id }) => id)] };
  if (!wrong?.length) return fail(settled, stage.failure, stage.green);
  return { ...settled, stage: { at: 'waiting', round: stage.round, wrong } };
}

/** The checks an arbiter calls wrong, with reasons. `undefined`: no usable answer. */
function parseDispute(text: string, red: readonly CheckResult[]): readonly WrongCheck[] | undefined {
  const found = lastObject(text, ['checks']);
  if (!Array.isArray(found?.checks)) return undefined;
  return (found.checks as unknown[]).flatMap((entry) => {
    const { id, fault, reason } = (entry ?? {}) as Record<string, unknown>;
    return fault === 'check' && typeof reason === 'string' && reason.length >= 15 && red.some((result) => result.id === id)
      ? [{ id: String(id), reason }]
      : [];
  });
}

/** Goes on after the judge corrected its checks: the same commit is examined again. */
export function resumeLeaf(leaf: LeafState, judge: string, proof: readonly ProofCommand[]): LeafState {
  if (leaf.stage.at !== 'waiting') return leaf;
  return { ...leaf, spec: { ...leaf.spec, judge, proof }, stage: { at: 'exam', round: leaf.stage.round + 1, exam: NEW_EXAM } };
}

/** How often reviewers may send back work whose checks all pass. */
const REVIEW_ROUNDS = 2;

function update(leaf: LeafState, change: Partial<Attempt>): LeafState {
  return { ...leaf, attempts: [...leaf.attempts.slice(0, -1), { ...current(leaf), ...change }] };
}

/**
 * A failed attempt. `progress` tells whether any machine sub-check went green:
 * without it the streak grows, and after `STALLS` attempts in a row without
 * progress the leaf is stuck wherever the ladder stands. The rest of the ladder
 * is work for a task that is not moving.
 */
function fail(leaf: LeafState, why: Failure, progress: boolean): LeafState {
  const failed = update(leaf, { failure: why });
  const stalls = progress ? 0 : failed.stalls + 1;
  if (stalls >= STALLS) return { ...failed, stalls, stage: { at: 'stuck', reason: stalled(why, stalls) } };
  const move = nextMove(failed.attempts.map((attempt) => ({ move: attempt.move, failure: attempt.failure! })));
  if (move === 'stuck') return { ...failed, stalls, stage: { at: 'stuck', reason: why.text } };
  return { ...failed, stalls, attempts: [...failed.attempts, { n: current(leaf).n + 1, move }], stage: { at: 'work' }, evidence: [] };
}

/** Why a leaf that made no progress at all is stuck. */
function stalled(why: Failure, stalls: number): string {
  return `No machine sub-check went green in ${String(stalls)} attempts in a row. Last failure: ${why.text.split('\n')[0]}`;
}

/** How a run with this leaf as its only work goes on. */
export function leafDecision(leaf: LeafState, estimates: Estimates): Decision {
  if (leaf.stage.at === 'stuck') return { actions: [], finish: { status: 'blocked', reason: leaf.stage.reason } };
  return { actions: leafActions(leaf, estimates) };
}
