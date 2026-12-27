/**
 * The examination of one commit: checks, review, reproduction, refutation.
 *
 * A leaf goes through it before it counts, and so does the finished product. It
 * passes only on what machines saw and on reviews that say what was looked at.
 */

import type { Action, SettledOutcome, Usage } from '../engine/index.js';
import { failure, type Failure } from './ladder.js';
import { parseReview, parseVerdicts } from './parse.js';
import { refutePrompt, REFUTER, REVIEWERS, reviewPrompt, type Angle } from './prompts.js';
import type { Brief, CheckReport, CheckResult, Finding, ProofCommand, Review, Verdict } from './types.js';

/** An agent that looks at a commit in a throwaway copy and answers with text. */
export interface LookInput {
  readonly commit: string;
  /** Shown to the agent as a diff up to `commit`. */
  readonly since?: string;
  /** Lay the files of this judge over the copy. Never for somebody who builds. */
  readonly judge?: string;
  readonly system: string;
  readonly prompt: string;
}

export interface CheckInput {
  readonly commit: string;
  readonly commands: readonly ProofCommand[];
  /** Passes when a file contains this text. */
  readonly quotes?: readonly { readonly id: string; readonly file: string; readonly quote: string }[];
  /** Lay the files of this judge over the copy, hidden ones included. */
  readonly judge?: string;
}

/** What is examined. It does not change while the examination runs. */
export interface Subject {
  /** Prefix of all its actions; unique for this commit. */
  readonly id: string;
  readonly brief: Brief;
  readonly commit: string;
  /** The reviewer of the change sees the difference to this commit. */
  readonly base: string;
  readonly proof: readonly ProofCommand[];
  readonly judge?: string;
  readonly angles: readonly Angle[];
  readonly hints: readonly string[];
  /** The author's models; a reviewer should be another one. */
  readonly authors: readonly string[];
}

/** One reviewer's chair: how often nobody usable sat there, and the review. */
interface Seat {
  readonly tries: number;
  readonly review?: Review;
}

export type ExamStage =
  | { readonly at: 'check'; readonly tries: number }
  | { readonly at: 'review'; readonly reviews: Readonly<Partial<Record<Angle, Seat>>> }
  /** `again`: a second reader insists on these and has written new proofs. */
  | { readonly at: 'reproduce'; readonly findings: readonly Finding[]; readonly again: boolean }
  | { readonly at: 'refute'; readonly tries: number; readonly findings: readonly Finding[]; readonly reproduced: readonly CheckResult[] }
  | { readonly at: 'passed' }
  | { readonly at: 'failed'; readonly failure: Failure; /** Checks that were red. */ readonly red: readonly CheckResult[] }
  /** Nobody could judge it, so nobody may call it good. */
  | { readonly at: 'unjudged'; readonly reason: string };

export interface Exam {
  readonly stage: ExamStage;
  /** Findings that do not block, unproven ones, refuted ones. */
  readonly remarks: readonly string[];
  /** What reviewers did and saw, by criterion. */
  readonly evidence: Review['checked'];
  readonly results: readonly CheckResult[];
}

/** An endpoint that answers with nonsense gets this many chances per review. */
const REVIEW_TRIES = 3;
/** A check that cannot even start is tried again once. */
const CHECK_TRIES = 2;

export const NEW_EXAM: Exam = { stage: { at: 'check', tries: 0 }, remarks: [], evidence: [], results: [] };

export function examActions({ stage }: Exam, subject: Subject, estimate: Usage): readonly Action[] {
  const { id, brief, commit, base } = subject;
  const look = (step: string, role: string, input: LookInput): Action => ({
    key: `${id}/${step}`,
    kind: 'look',
    slot: 'agent',
    input,
    model: { role, purpose: 'prove', estimate, avoid: subject.authors },
  });
  const check = (step: string, input: CheckInput): Action => ({ key: `${id}/${step}`, kind: 'check', slot: 'check', input });
  switch (stage.at) {
    case 'check':
      return [check(`check-${String(stage.tries + 1)}`, {
        commit,
        commands: subject.proof,
        ...(subject.judge ? { judge: subject.judge } : {}),
      })];
    case 'review':
      return subject.angles
        .filter((angle) => !stage.reviews[angle]?.review)
        .map((angle) => look(`review-${angle}-${String((stage.reviews[angle]?.tries ?? 0) + 1)}`, 'reviewer', {
          commit,
          ...(angle === 'diff' ? { since: base } : {}),
          system: REVIEWERS[angle],
          prompt: reviewPrompt(brief, angle === 'diff' ? subject.hints : []),
        }));
    case 'reproduce':
      return [check(stage.again ? 'reproduce-again' : 'reproduce', {
        commit,
        commands: stage.findings.flatMap(({ proof }, index) =>
          proof && 'script' in proof
            // The line counts, not the exit code: a script that breaks proves nothing.
            ? [{ id: String(index), command: runnable(proof.script), expect: '(?:^|\\n)DEFECT:', timeoutMs: 120_000 }]
            : []),
        quotes: stage.findings.flatMap(({ proof }, index) =>
          proof && 'quote' in proof ? [{ id: String(index), ...proof }] : []),
      })];
    case 'refute':
      return [look(`refute-${String(stage.tries + 1)}`, 'refuter', {
        commit,
        since: base,
        system: REFUTER,
        prompt: refutePrompt(brief, stage.findings, stage.reproduced),
      })];
    default:
      return [];
  }
}

/** `step` is the key of the action without the subject's prefix. */
export function reduceExam(exam: Exam, subject: Subject, step: string, outcome: SettledOutcome, model?: string): Exam {
  const { stage } = exam;
  const value = outcome.status === 'ok' ? outcome.value : undefined;

  if (stage.at === 'check' && step === `check-${String(stage.tries + 1)}`) {
    if (value === undefined) {
      const tries = stage.tries + 1;
      if (tries < CHECK_TRIES) return { ...exam, stage: { at: 'check', tries } };
      const error = outcome.status === 'failed' ? outcome.error : 'no result';
      return { ...exam, stage: { at: 'failed', red: [], failure: failure('check', `The checks could not run on this result: ${error}`) } };
    }
    const { results } = value as CheckReport;
    const red = notPassed(subject.proof, results);
    if (red.length > 0) return { ...exam, results, stage: { at: 'failed', red, failure: checkFailure(subject, red) } };
    return review({ ...exam, results, stage: { at: 'review', reviews: {} } }, subject);
  }

  if (stage.at === 'review' && step.startsWith('review-')) {
    const angle = step.split('-')[1] as Angle;
    const seat = stage.reviews[angle] ?? { tries: 0 };
    if (seat.review || step !== `review-${angle}-${String(seat.tries + 1)}`) return exam;
    const answer = typeof value === 'string' ? parseReview(value, subject.brief.criteria) : undefined;
    // A reviewer that is the builder's own model is not an independent review: label it,
    // and do not let it count as a gate (per issue #153).
    const reviewer = model;
    const independent = reviewer === undefined || !subject.authors.includes(reviewer);
    const next: Seat = {
      tries: seat.tries + 1,
      ...(answer && independent ? { review: answer } : {}),
    };
    const nextExam = !independent ? remark(exam, [`self-review, not independent (${angle})`]) : exam;
    return review({ ...nextExam, stage: { at: 'review', reviews: { ...stage.reviews, [angle]: next } } }, subject);
  }

  if (stage.at === 'reproduce' && step === (stage.again ? 'reproduce-again' : 'reproduce')) {
    const results = (value as CheckReport | undefined)?.results ?? [];
    const reproduced = stage.findings.map((_, index): CheckResult =>
      results.find(({ id }) => id === String(index)) ?? { id: String(index), ok: false, reason: 'there is no proof', excerpt: '' });
    // A proof that does not work proves neither the defect nor its absence.
    if (!stage.again) return { ...exam, stage: { at: 'refute', tries: 0, findings: stage.findings, reproduced } };
    return judged(exam, stage.findings, reproduced);
  }

  if (stage.at === 'refute' && step === `refute-${String(stage.tries + 1)}`) {
    const { findings, reproduced } = stage;
    const verdicts = typeof value === 'string' ? parseVerdicts(value) : [];
    const said = (index: number): Verdict | undefined => verdicts.find(({ finding }) => finding === index + 1);
    const open = findings.some((_, index) => !reproduced[index]!.ok && !said(index));
    if (open) {
      const tries = stage.tries + 1;
      if (tries < REVIEW_TRIES) return { ...exam, stage: { ...stage, tries } };
      return { ...exam, stage: { at: 'unjudged', reason: `nobody could say whether this is a defect: ${findings.map(({ title }) => title).join('; ')}` } };
    }
    const noted = remark(exam, findings.flatMap(({ title }, index) => {
      const verdict = said(index);
      return verdict && !verdict.real ? [`Refuted: ${title} (${verdict.reason})`] : [];
    }));
    const real = findings.map((_, index) => index).filter((index) => said(index)?.real !== false);
    const sure = real.filter((index) => reproduced[index]!.ok);
    if (sure.length > 0 || real.length === 0) {
      return judged(noted, sure.map((index) => findings[index]!), sure.map((index) => reproduced[index]!));
    }
    return {
      ...noted,
      stage: {
        at: 'reproduce',
        again: true,
        findings: real.map((index) => {
          const proof = said(index)!.proof ?? findings[index]!.proof;
          return { ...findings[index]!, ...(proof ? { proof } : {}) };
        }),
      },
    };
  }
  return exam;
}

/** The findings that a machine has seen decide. */
function judged(exam: Exam, findings: readonly Finding[], reproduced: readonly CheckResult[]): Exam {
  const real = findings.filter((_, index) => reproduced[index]!.ok);
  const lost = findings.filter((_, index) => !reproduced[index]!.ok);
  const noted = remark(exam, lost.map(({ title }) => `Reported but not reproducible: ${title}`));
  return { ...noted, stage: real.length === 0 ? { at: 'passed' } : { at: 'failed', red: [], failure: reviewFailure(real, reproduced.filter(({ ok }) => ok)) } };
}

/** Asked for a shell script, models still send JavaScript now and then. */
function runnable(script: string): string {
  const node = /^\s*(?:#!.*\bnode\b|\/\/|import\s[^\n]*['"]|import\s*\{|const\s|let\s|\(?async\s)/u.test(script);
  const bash = /^\s*#!.*\bbash\b/u.test(script);
  const program = node ? 'node -' : bash ? 'bash -s' : 'sh -s';
  return `${program} 2>&1 <<'ULTRA_PROOF'\n${script.replace(/^\s*#!.*\n/u, '')}\nULTRA_PROOF\ntrue`;
}

const remark = (exam: Exam, more: readonly string[]): Exam =>
  more.length === 0 ? exam : { ...exam, remarks: [...exam.remarks, ...more] };

/** Every command has to have passed. A result that is not there is not a pass. */
export function notPassed(proof: readonly ProofCommand[], results: readonly CheckResult[]): readonly CheckResult[] {
  return proof.flatMap(({ id }) => {
    const result = results.find((entry) => entry.id === id);
    if (result?.ok) return [];
    return [result ?? { id, ok: false, reason: 'did not run', excerpt: '' }];
  });
}

/** What is red, in words for a builder: hidden checks give away only what they are about. */
export function checkFailure({ brief, proof }: Pick<Subject, 'brief' | 'proof'>, red: readonly CheckResult[]): Failure {
  const text = red.map(({ id, reason, excerpt }) => {
    const command = proof.find((entry) => entry.id === id)!;
    if (!command.hidden) return `$ ${command.command}\n${reason}\n${excerpt}`.trim();
    const about = brief.criteria.find((criterion) => criterion.id === command.criterion);
    return `A check you do not see failed. It is about: ${about ? `${about.id}: ${about.text}` : brief.goal}`;
  });
  return failure('check', [...new Set(text)].join('\n\n'));
}

function review(exam: Exam, { angles }: Subject): Exam {
  if (exam.stage.at !== 'review') return exam;
  const { reviews } = exam.stage;
  const silent = angles.find((angle) => !reviews[angle]?.review && (reviews[angle]?.tries ?? 0) >= REVIEW_TRIES);
  if (silent) {
    return { ...exam, stage: { at: 'unjudged', reason: `no reviewer gave a usable answer (${silent}, ${String(REVIEW_TRIES)} tries)` } };
  }
  if (angles.some((angle) => !reviews[angle]?.review)) return exam;
  const answers = angles.map((angle) => reviews[angle]!.review!);
  const all = answers.flatMap(({ findings }) => findings);
  const serious = all.filter(({ blocking }) => blocking);
  const noted: Exam = {
    ...remark(exam, all.flatMap(({ title, blocking }) => (blocking ? [] : [`Minor: ${title}`]))),
    evidence: answers.flatMap(({ checked }) => checked),
  };
  return { ...noted, stage: serious.length > 0 ? { at: 'reproduce', findings: serious, again: false } : { at: 'passed' } };
}

function reviewFailure(real: readonly Finding[], reproduced: readonly CheckResult[]): Failure {
  const text = real.map((finding, index) => {
    const output = reproduced[index]?.excerpt ?? '';
    const { proof } = finding;
    const shown = proof && 'script' in proof
      ? `This script shows it:\n${proof.script}\nIt printed:\n${output}`
      : proof ? `In ${proof.file}:\n${proof.quote}` : '';
    return `${finding.title}\n${finding.why}\n${shown}`;
  });
  return failure('review', text.join('\n\n'), real.map(({ title }) => title).join('\n'));
}
