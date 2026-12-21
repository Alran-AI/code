/**
 * One leaf from task to proven commit: work, rules, checks, review, refutation.
 *
 * A pure state machine. It is `proven` only after machines and, by risk,
 * independent reviewers have looked at the exact commit; nothing a worker says
 * moves it forward.
 */

import type { Action, Decision, PolicyEvent, Usage } from '../engine/index.js';
import { failure, nextMove, type Failure, type Move } from './ladder.js';
import { parseReview, parseVerdicts } from './parse.js';
import { refutePrompt, REFUTER, REVIEWERS, reviewPrompt, WORKER, workPrompt, type Angle } from './prompts.js';
import type {
  CheckReport,
  CheckResult,
  Finding,
  Handoff,
  LeafSpec,
  ProofCommand,
  Review,
  WorkReport,
} from './types.js';

export interface WorkInput {
  readonly workspace: string;
  /** `continue`: go on in the workspace as it is, if it is still there. */
  readonly continue: boolean;
  /** Commit to start from. */
  readonly ref: string;
  /** Commit the whole change of the leaf is measured against. */
  readonly base: string;
  readonly system: string;
  readonly prompt: string;
  readonly rules: Pick<LeafSpec, 'scope' | 'forbidden' | 'mayChangeTests'>;
}

/** An agent that looks at a commit in a throwaway copy and answers with text. */
export interface LookInput {
  readonly commit: string;
  /** Shown to the agent as a diff up to `commit`. */
  readonly since?: string;
  readonly system: string;
  readonly prompt: string;
}

export interface CheckInput {
  readonly commit: string;
  readonly commands: readonly ProofCommand[];
  /** Passes when a file contains this text. */
  readonly quotes?: readonly { readonly id: string; readonly file: string; readonly quote: string }[];
  /** Lay the hidden files of the judge over the copy. */
  readonly judge: boolean;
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
  | { readonly at: 'check'; readonly tries: number }
  | { readonly at: 'review'; readonly reviews: Readonly<Partial<Record<Angle, Seat>>> }
  | { readonly at: 'reproduce'; readonly findings: readonly Finding[] }
  | { readonly at: 'refute'; readonly findings: readonly Finding[]; readonly reproduced: readonly CheckResult[] }
  | { readonly at: 'proven' }
  | { readonly at: 'stuck'; readonly reason: string };

/** One reviewer's chair: who sat there without a usable answer, and the review. */
interface Seat {
  readonly tries: number;
  readonly review?: Review;
}

export interface LeafState {
  readonly spec: LeafSpec;
  readonly base: string;
  /** Oldest first; the last one is under way or decided. */
  readonly attempts: readonly Attempt[];
  readonly stage: Stage;
  /** Findings that do not block, unproven ones, and what reviewers looked at. */
  readonly remarks: readonly string[];
  readonly evidence: readonly string[];
}

export interface LeafEstimates {
  readonly work: Usage;
  readonly look: Usage;
}

/** An endpoint that answers with nonsense gets this many chances per review. */
const REVIEW_TRIES = 3;
/** A check that cannot even start is tried again once. */
const CHECK_TRIES = 2;

export function startLeaf(spec: LeafSpec, base: string): LeafState {
  return { spec, base, attempts: [{ n: 1, move: 'first' }], stage: { at: 'work' }, remarks: [], evidence: [] };
}

const current = (leaf: LeafState): Attempt => leaf.attempts.at(-1)!;
const keyOf = (leaf: LeafState, step: string): string => `${leaf.spec.id}/${String(current(leaf).n)}/${step}`;

export function provenCommit(leaf: LeafState): string | undefined {
  return leaf.stage.at === 'proven' ? current(leaf).commit : undefined;
}

/** Risky or suspicious work is looked at from more sides. */
function angles(leaf: LeafState): readonly Angle[] {
  const { risk } = leaf.spec;
  if (risk === 'high') return ['diff', 'behaviour'];
  return risk === 'normal' || (current(leaf).hints?.length ?? 0) > 0 ? ['diff'] : [];
}

export function leafActions(leaf: LeafState, estimates: LeafEstimates): readonly Action[] {
  const { spec, base, stage } = leaf;
  const attempt = current(leaf);
  const commit = attempt.commit ?? base;
  const authors = leaf.attempts.flatMap(({ model }) => (model ? [model] : []));
  const look = (step: string, role: string, input: LookInput): Action => ({
    key: keyOf(leaf, step),
    kind: 'look',
    slot: 'agent',
    input,
    model: { role, purpose: 'prove', estimate: estimates.look, avoid: attempt.model ? [attempt.model] : [] },
  });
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
        system: WORKER,
        prompt: workPrompt(spec, base, before, attempt.move),
        rules: {
          scope: spec.scope,
          forbidden: spec.forbidden,
          ...(spec.mayChangeTests ? { mayChangeTests: true } : {}),
        },
      };
      return [{
        key: keyOf(leaf, 'work'),
        kind: 'work',
        slot: 'agent',
        input,
        model: { role: 'worker', purpose: 'build', estimate: estimates.work, ...(attempt.move === 'switch' ? { avoid: authors } : {}) },
      }];
    }
    case 'check': {
      const input: CheckInput = { commit, commands: spec.proof, judge: true };
      return [{ key: keyOf(leaf, `check-${String(stage.tries + 1)}`), kind: 'check', slot: 'check', input }];
    }
    case 'review':
      return angles(leaf)
        .filter((angle) => !stage.reviews[angle]?.review)
        .map((angle) => look(`review-${angle}-${String((stage.reviews[angle]?.tries ?? 0) + 1)}`, 'reviewer', {
          commit,
          ...(angle === 'diff' ? { since: base } : {}),
          system: REVIEWERS[angle],
          prompt: reviewPrompt(spec, angle === 'diff' ? (attempt.hints ?? []) : []),
        }));
    case 'reproduce': {
      const input: CheckInput = {
        commit,
        commands: stage.findings.flatMap(({ proof }, index) =>
          proof && 'script' in proof
            // The line counts, not the exit code: a script that breaks proves nothing.
            ? [{ id: String(index), command: `(${proof.script}\n) 2>&1 || true`, expect: '(?:^|\\n)DEFECT:', timeoutMs: 120_000 }]
            : []),
        quotes: stage.findings.flatMap(({ proof }, index) =>
          proof && 'quote' in proof ? [{ id: String(index), ...proof }] : []),
        judge: false,
      };
      return [{ key: keyOf(leaf, 'reproduce'), kind: 'check', slot: 'check', input }];
    }
    case 'refute':
      return [look('refute', 'refuter', {
        commit,
        since: base,
        system: REFUTER,
        prompt: refutePrompt(spec, stage.findings, stage.reproduced),
      })];
    default:
      return [];
  }
}

export type Settled = Extract<PolicyEvent, { type: 'settled' }>;

/** Takes the result of one of this leaf's actions; anything else changes nothing. */
export function reduceLeaf(leaf: LeafState, { action, outcome, model }: Settled): LeafState {
  const prefix = keyOf(leaf, '');
  if (!action.key.startsWith(prefix) || outcome.status === 'cancelled') return leaf;
  const step = action.key.slice(prefix.length);
  const { stage } = leaf;
  const value = outcome.status === 'ok' ? outcome.value : undefined;
  const error = outcome.status === 'failed' ? outcome.error : 'no result';

  if (stage.at === 'work' && step === 'work') {
    const known = update(leaf, model ? { model } : {});
    if (value === undefined) return fail(known, failure('agent', `The worker broke off: ${error}`));
    const report = value as WorkReport;
    const done = update(known, {
      commit: report.commit,
      files: report.files,
      hints: report.hints,
      handoff: report.handoff,
    });
    if (report.violations.length > 0) {
      const text = report.violations.map(({ file, detail }) => (file ? `${file}: ${detail}` : detail)).join('\n');
      return fail(done, failure('rule', `${text}\nThis is refused no matter how good the rest is. Undo it.`, text));
    }
    return { ...done, stage: { at: 'check', tries: 0 } };
  }

  if (stage.at === 'check' && step === `check-${String(stage.tries + 1)}`) {
    if (value === undefined) {
      const tries = stage.tries + 1;
      if (tries < CHECK_TRIES) return { ...leaf, stage: { at: 'check', tries } };
      return fail(leaf, failure('check', `The checks could not run on this result: ${error}`));
    }
    const red = missing(leaf.spec.proof, value as CheckReport);
    if (red.length > 0) return fail(leaf, checkFailure(leaf.spec, red));
    return review({ ...leaf, stage: { at: 'review', reviews: {} } });
  }

  if (stage.at === 'review' && step.startsWith('review-')) {
    const angle = step.split('-')[1] as Angle;
    const seat = stage.reviews[angle] ?? { tries: 0 };
    if (seat.review || step !== `review-${angle}-${String(seat.tries + 1)}`) return leaf;
    const answer = typeof value === 'string' ? parseReview(value, leaf.spec.criteria) : undefined;
    const next: Seat = { tries: seat.tries + 1, ...(answer ? { review: answer } : {}) };
    return review({ ...leaf, stage: { at: 'review', reviews: { ...stage.reviews, [angle]: next } } });
  }

  if (stage.at === 'reproduce' && step === 'reproduce') {
    const results = (value as CheckReport | undefined)?.results ?? [];
    const hit = stage.findings.flatMap((finding, index) => {
      const result = results.find(({ id }) => id === String(index));
      return result?.ok ? [{ finding, result }] : [];
    });
    const lost = stage.findings.filter((finding) => !hit.some((entry) => entry.finding === finding));
    const noted = remark(leaf, lost.map(({ title }) => `Reported but not reproducible: ${title}`));
    if (hit.length === 0) return { ...noted, stage: { at: 'proven' } };
    return {
      ...noted,
      stage: { at: 'refute', findings: hit.map(({ finding }) => finding), reproduced: hit.map(({ result }) => result) },
    };
  }

  if (stage.at === 'refute' && step === 'refute') {
    // No answer refutes nothing.
    const verdicts = typeof value === 'string' ? parseVerdicts(value) : [];
    const wrong = (index: number): string | undefined => verdicts.find(({ finding, real }) => finding === index + 1 && !real)?.reason;
    const real = stage.findings.filter((_, index) => wrong(index) === undefined);
    const noted = remark(leaf, stage.findings.flatMap(({ title }, index) => {
      const reason = wrong(index);
      return reason === undefined ? [] : [`Refuted: ${title} (${reason})`];
    }));
    return real.length === 0 ? { ...noted, stage: { at: 'proven' } } : fail(noted, reviewFailure(real, stage));
  }
  return leaf;
}

function update(leaf: LeafState, change: Partial<Attempt>): LeafState {
  return { ...leaf, attempts: [...leaf.attempts.slice(0, -1), { ...current(leaf), ...change }] };
}

const remark = (leaf: LeafState, more: readonly string[]): LeafState =>
  more.length === 0 ? leaf : { ...leaf, remarks: [...leaf.remarks, ...more] };

function fail(leaf: LeafState, why: Failure): LeafState {
  const failed = update(leaf, { failure: why });
  const move = nextMove(failed.attempts.map((attempt) => ({ move: attempt.move, failure: attempt.failure! })));
  if (move === 'stuck') return { ...failed, stage: { at: 'stuck', reason: why.text } };
  return {
    ...failed,
    attempts: [...failed.attempts, { n: current(leaf).n + 1, move }],
    stage: { at: 'work' },
    evidence: [],
  };
}

/** Every command has to have passed. A result that is not there is not a pass. */
function missing(proof: readonly ProofCommand[], report: CheckReport): readonly CheckResult[] {
  return proof.flatMap(({ id }) => {
    const result = report.results.find((entry) => entry.id === id);
    if (result?.ok) return [];
    return [result ?? { id, ok: false, reason: 'did not run', excerpt: '' }];
  });
}

function checkFailure(spec: LeafSpec, red: readonly CheckResult[]): Failure {
  const text = red.map(({ id, reason, excerpt }) => {
    const proof = spec.proof.find((entry) => entry.id === id)!;
    if (!proof.hidden) return `$ ${proof.command}\n${reason}\n${excerpt}`.trim();
    const about = spec.criteria.find((criterion) => criterion.id === proof.criterion);
    return `A check you do not see failed. It is about: ${about ? `${about.id}: ${about.text}` : spec.goal}`;
  });
  return failure('check', [...new Set(text)].join('\n\n'));
}

function review(leaf: LeafState): LeafState {
  if (leaf.stage.at !== 'review') return leaf;
  const { reviews } = leaf.stage;
  const needed = angles(leaf);
  const silent = needed.find((angle) => !reviews[angle]?.review && (reviews[angle]?.tries ?? 0) >= REVIEW_TRIES);
  // Without a usable review nobody has looked, so nobody may call it proven.
  if (silent) {
    return { ...leaf, stage: { at: 'stuck', reason: `no reviewer gave a usable answer (${silent}, ${String(REVIEW_TRIES)} tries)` } };
  }
  if (needed.some((angle) => !reviews[angle]?.review)) return leaf;
  const answers = needed.map((angle) => reviews[angle]!.review!);
  const all = answers.flatMap(({ findings }) => findings);
  const serious = all.filter(({ blocking, proof }) => blocking && proof);
  const noted: LeafState = {
    ...remark(leaf, all.flatMap(({ title, blocking, proof }) =>
      blocking && proof ? [] : [`${blocking ? 'Reported without proof' : 'Minor'}: ${title}`])),
    evidence: answers.flatMap(({ checked }) => checked.map(({ criterion, evidence }) => `${criterion}: ${evidence}`)),
  };
  return { ...noted, stage: serious.length > 0 ? { at: 'reproduce', findings: serious } : { at: 'proven' } };
}

function reviewFailure(real: readonly Finding[], { findings, reproduced }: Extract<Stage, { at: 'refute' }>): Failure {
  const text = real.map((finding) => {
    const output = reproduced[findings.indexOf(finding)]?.excerpt ?? '';
    const { proof } = finding;
    const shown = proof && 'script' in proof
      ? `This script shows it:\n${proof.script}\nIt printed:\n${output}`
      : proof ? `In ${proof.file}:\n${proof.quote}` : '';
    return `${finding.title}\n${finding.why}\n${shown}`;
  });
  return failure('review', text.join('\n\n'), real.map(({ title }) => title).join('\n'));
}

/** How a run with this leaf as its only work goes on. */
export function leafDecision(leaf: LeafState, estimates: LeafEstimates): Decision {
  if (leaf.stage.at === 'stuck') return { actions: [], finish: { status: 'blocked', reason: leaf.stage.reason } };
  return { actions: leafActions(leaf, estimates) };
}
