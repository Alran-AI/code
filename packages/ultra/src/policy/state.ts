/** What is known about a run, and what can be read from it. */

import type { EndStatus, ModelRef } from '../engine/index.js';
import type { Contract, ContractCriterion, ContractState } from './contract.js';
import type { Exam } from './exam.js';
import type { JudgeCheck, JudgeState } from './judge.js';
import type { Failure } from './ladder.js';
import type { Estimates, WrongCheck } from './leaf.js';
import { amended } from './rethink.js';
import type { Approach } from './strategies.js';
import { leavesOf, type Tree } from './tree.js';
import type { Omission, ProofCommand } from './types.js';

export interface RunInput {
  /** What the user typed. */
  readonly goal: string;
  /** Commit everything starts from. */
  readonly base: string;
  /** The project's own checks. Those that are green at `base` have to stay green. */
  readonly gates: readonly ProofCommand[];
  /** Wait for answers to questions. Otherwise the defaults are taken and written down. */
  readonly ask: boolean;
  /** Stop when the plan is there. Whoever resumes the run lets it build. */
  readonly planOnly?: boolean;
  readonly estimates: Estimates;
  readonly approach?: Approach;
  /** Nothing starts before this command of the user succeeds. */
  readonly when?: string;
  /** Parts to leave out, to measure what they are worth. Never for real work. */
  readonly without?: readonly Omission[];
  /** Pre-existing red tests are not a blocker; the user said so explicitly. */
  readonly allowRedBaseline: boolean;
  /** The models that build. Never empty: defaults to the user's default model. */
  readonly worker?: readonly ModelRef[];
}

/** Waits for `command`, and says where the project stands then. */
export interface AwaitInput {
  readonly command: string;
  readonly everyMs: number;
}

export interface DeliverInput {
  readonly commit: string;
  readonly branch: string;
}

/** Something the user said, on its way into the contract. */
export interface Steer {
  readonly text: string;
  readonly tries: number;
}

/**
 * Something the user said, and what became of it. The words themselves live
 * in `words`; this is what the board remembers for the user: said when, and
 * whether the contract took them in. `pending` while the contract does not
 * know it yet; `applied` once the contract has taken the words in;
 * `noted` when they are part of the request but change nothing in it;
 * `rejected` when no model could make sense of them, with `reason` why.
 */
export interface SteerRecord {
  readonly text: string;
  /** Epoch milliseconds: when the user said it. */
  readonly at: number;
  readonly state: 'pending' | 'applied' | 'noted' | 'rejected';
  /** Why it could not be applied, when it was rejected. */
  readonly reason?: string;
}

export interface Ask {
  readonly question: string;
  /** What the asking side adds from the log, for questions about what happened when. */
  readonly story: string;
  readonly answer?: string;
}

export interface RunState {
  readonly runId: string;
  readonly input: RunInput;
  /** What the user has added to the request since. */
  readonly words: readonly string[];
  /** Of these, what the contract does not know yet. */
  readonly steers: readonly Steer[];
  /** All of these, in the order they were said, with what became of each. */
  readonly said: readonly SteerRecord[];
  /** What earlier words have changed, in lines for people. */
  readonly changes: readonly string[];
  readonly asks: readonly Ask[];
  /** The user has said that a planned run may build. */
  readonly go?: boolean;
  /** What the run waited for has happened. */
  readonly begun?: boolean;
  /** The user has stopped it. */
  readonly halted?: boolean;
  readonly contract: ContractState;
  /** The project's checks as they were before anything was built. */
  readonly before?: { readonly green: readonly ProofCommand[]; readonly red: readonly string[] };
  readonly judge: JudgeState;
  /** The last checks that were ready. They apply while the judge corrects one. */
  readonly bench?: { readonly judge: string; readonly checks: readonly JudgeCheck[]; readonly heard: number };
  /** Everything about the contract that has changed since the first checks were written. */
  readonly wrong: readonly WrongCheck[];
  /** How much of it the judge has been told. */
  readonly heard: number;
  /** Planning, building and merging, from the moment the judge is ready. */
  readonly tree?: Tree;
  /** Examination of the finished product. */
  readonly acceptance?: Exam;
  /** Why earlier acceptances failed. */
  readonly rejected: readonly Failure[];
  /** Acceptances that no longer count, because the user has said something since. */
  readonly voided: number;
  /** Building is over. Only delivery is left. */
  readonly verdict?: { readonly status: EndStatus; readonly reason: string };
  readonly delivered?: { readonly n: number; readonly commit: string; readonly branch: string; readonly error?: string };
}

/** The contract everybody works with, once nothing in it is open any more. */
export function agreed({ contract, tree }: RunState): Contract | undefined {
  return contract.at === 'ready' && contract.contract.questions.length === 0 ? amended(contract.contract, tree?.amendments ?? []) : undefined;
}

/** What has to be true for `succeeded`. */
export const required = (contract: Contract): readonly ContractCriterion[] => contract.criteria.filter(({ priority }) => priority !== 'could');

/** The judge does not write checks for extras, so that nobody fails on them. */
export const judged = (contract: Contract): Contract => ({ ...contract, criteria: required(contract) });

/** The last commit where everything that was put together was proven together. */
export function candidate({ tree, input }: RunState): string | undefined {
  return tree && tree.green !== input.base ? tree.green : undefined;
}

export interface Standing {
  readonly criterion: ContractCriterion;
  /** `checked`: by a machine, `reviewed`: only by a reader, `yours`: the user has to look. */
  readonly state: 'checked' | 'reviewed' | 'yours' | 'open';
  readonly evidence: readonly string[];
}

/** Criterion by criterion: what is known about `green`, and from whom. */
export function standing(state: RunState): readonly Standing[] {
  const contract = agreed(state);
  if (!contract) return [];
  const seen = state.tree ? leavesOf(state.tree).flatMap(({ evidence }) => evidence) : [];
  const accepted = state.acceptance?.stage.at === 'passed';
  return contract.criteria.map((criterion): Standing => {
    const evidence = [...(state.acceptance?.evidence ?? []), ...seen]
      .filter((entry) => entry.criterion === criterion.id)
      .map((entry) => entry.evidence);
    const checks = state.judge.checks.filter((proof) => proof.criterion === criterion.id);
    if (criterion.proof === 'human') return { criterion, state: 'yours', evidence };
    const passes = checks.length > 0 && checks.every(({ id }) => state.tree?.passing.includes(id));
    if (!accepted) return { criterion, state: passes ? 'checked' : 'open', evidence };
    if (criterion.priority === 'could') return { criterion, state: 'open', evidence };
    return { criterion, state: checks.length > 0 ? 'checked' : 'reviewed', evidence: [...checks.map(({ command }) => command), ...evidence] };
  });
}
