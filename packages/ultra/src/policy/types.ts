/** The words planners, workers, checks and reviewers share. All of it is plain JSON. */

/** One thing that must be true, in the words of the contract. */
export interface Criterion {
  readonly id: string;
  readonly text: string;
}

/** A command that decides. It passes with exit code 0 and, if given, a match of `expect`. */
export interface ProofCommand {
  readonly id: string;
  /** Run by `/bin/sh` at the root of a clean copy of the result, without network. */
  readonly command: string;
  readonly expect?: string;
  readonly criterion?: string;
  readonly timeoutMs?: number;
  /** The worker never learns the command, only which criterion it is about. */
  readonly hidden?: boolean;
  /** Written by the judge of this run, not by the project. Judges can be wrong. */
  readonly judged?: boolean;
}

/** How much damage a mistake would do. It decides how much review a leaf gets. */
export type Risk = 'low' | 'normal' | 'high';

/** What everybody who works on something or judges it has to know. */
export interface Brief {
  readonly goal: string;
  /** What this is a part of. Only `goal` and `criteria` count here. */
  readonly context?: string;
  readonly criteria: readonly Criterion[];
  /** Globs the worker may change. An exact path also grants a test or a check configuration. */
  readonly scope: readonly string[];
  readonly interfaces: readonly string[];
  readonly decisions: readonly string[];
}

/** A task that fits into one fresh context. */
export interface LeafSpec extends Brief {
  readonly id: string;
  readonly forbidden: readonly string[];
  readonly proof: readonly ProofCommand[];
  /** Every changed file also has to be in each of these sets of globs. They come from the strategy, not from a planner. */
  readonly within?: readonly (readonly string[])[];
  /** Name of the set of files the judge's commands need. */
  readonly judge?: string;
  readonly risk: Risk;
  /** Only for measuring what reviews are worth. */
  readonly unreviewed?: boolean;
  /** Normally tests that exist are read-only for the worker. */
  readonly mayChangeTests?: boolean;
  /** Existing tests it may change. Without this list, those that `scope` names exactly. */
  readonly tests?: readonly string[];
  /** What earlier workers learned about this project. */
  readonly notes?: string;
}

/** What a worker says about its work. Useful for planning, worth nothing as proof. */
export interface Handoff {
  readonly done: readonly string[];
  readonly evidence: readonly string[];
  readonly deviations: readonly string[];
  readonly surprises: readonly string[];
  readonly concerns: readonly string[];
  readonly followUps: readonly string[];
  /** The worker did not write one. */
  readonly missing?: boolean;
}

/** A rule the change breaks. No judgement needed, so no model is asked. */
export interface Violation {
  readonly rule: 'scope' | 'secret' | 'link' | 'tests' | 'checks' | 'empty';
  readonly file?: string;
  readonly detail: string;
}

export interface WorkReport {
  readonly commit: string;
  /** The commit the work really started from, which can be older than the one asked for. */
  readonly base: string;
  readonly files: readonly string[];
  readonly end: 'done' | 'timeout' | 'steps' | 'budget';
  readonly handoff: Handoff;
  readonly violations: readonly Violation[];
  /** Places a reviewer should look at first. */
  readonly hints: readonly string[];
}

export interface CheckResult {
  readonly id: string;
  readonly ok: boolean;
  /** One line. */
  readonly reason: string;
  /** The few lines of output that matter. */
  readonly excerpt: string;
  readonly log?: string;
}

export interface CheckReport {
  readonly results: readonly CheckResult[];
}

/** A finding has to come with something a machine can confirm. */
export type FindingProof =
  /** Prints a line that starts with `DEFECT:` when the defect is there. */
  | { readonly script: string }
  /** Text that is in the file, word for word. */
  | { readonly file: string; readonly quote: string };

export interface Finding {
  readonly title: string;
  readonly why: string;
  readonly blocking: boolean;
  readonly criterion?: string;
  readonly proof?: FindingProof;
}

export interface Review {
  readonly checked: readonly { readonly criterion: string; readonly evidence: string }[];
  readonly findings: readonly Finding[];
}

export interface Verdict {
  readonly finding: number;
  readonly real: boolean;
  readonly reason: string;
  /** A better proof, when the first one did not work. */
  readonly proof?: FindingProof;
}

/** Parts of Ultra that a measurement can leave out. */
export const OMISSIONS = ['hidden-checks', 'reviews', 'step-back', 'notes'] as const;
export type Omission = (typeof OMISSIONS)[number];
