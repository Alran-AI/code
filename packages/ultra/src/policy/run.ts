/**
 * A whole run: contract, judge, building, acceptance, delivery.
 *
 * A pure policy for the engine. Only one place in it says `succeeded`: after an
 * examination of the finished product against the contract and the request.
 */

import type { Action, Decision, EndStatus, Policy, PolicyEvent, PolicyView } from '../engine/index.js';
import { answer, contractActions, NEW_CONTRACT, reduceContract, type Contract, type ContractCriterion, type ContractState } from './contract.js';
import { examActions, NEW_EXAM, notPassed, reduceExam, type Exam, type Subject } from './exam.js';
import { correctJudge, judgeActions, judgeName, NEW_JUDGE, reduceJudge, type JudgeState } from './judge.js';
import type { Failure } from './ladder.js';
import { authorsOf, leafActions, provenCommit, reduceLeaf, resumeLeaf, startLeaf, type Estimates, type LeafState } from './leaf.js';
import type { CheckReport, LeafSpec, ProofCommand } from './types.js';

export interface RunInput {
  /** What the user typed. */
  readonly goal: string;
  /** Commit everything starts from. */
  readonly base: string;
  /** The project's own checks. Those that are green at `base` have to stay green. */
  readonly gates: readonly ProofCommand[];
  /** Wait for answers to questions. Otherwise the defaults are taken and written down. */
  readonly ask: boolean;
  readonly estimates: Estimates;
}

export interface DeliverInput {
  readonly commit: string;
  readonly branch: string;
}

export interface RunState {
  readonly runId: string;
  readonly input: RunInput;
  readonly contract: ContractState;
  /** The project's checks as they were before anything was built. */
  readonly before?: { readonly green: readonly ProofCommand[]; readonly red: readonly string[] };
  readonly judge: JudgeState;
  /** One after the other; a later one mends what the acceptance found. */
  readonly leaves: readonly LeafState[];
  /** Examination of the finished product. */
  readonly acceptance?: Exam;
  /** Why earlier acceptances failed. */
  readonly rejected: readonly Failure[];
  /** Building is over. Only delivery is left. */
  readonly verdict?: { readonly status: EndStatus; readonly reason: string };
  readonly delivered?: { readonly commit: string; readonly branch: string; readonly error?: string };
}

/** The product is examined this often before the run ends as `partial`. */
const ACCEPTANCES = 3;

export const runPolicy: Policy<RunState | undefined> = {
  initial: undefined,
  reduce(state, event) {
    if (event.type === 'created') {
      return {
        runId: event.runId,
        input: event.input as RunInput,
        contract: NEW_CONTRACT,
        judge: NEW_JUDGE,
        leaves: [],
        rejected: [],
      };
    }
    return state && advance(absorb(state, event));
  },
  decide: (state, view) => decide(state!, view),
};

/** The contract everybody works with, once nothing in it is open any more. */
export function agreed({ contract }: RunState): Contract | undefined {
  return contract.at === 'ready' && contract.contract.questions.length === 0 ? contract.contract : undefined;
}

/** What has to be true for `succeeded`. */
const required = (contract: Contract): readonly ContractCriterion[] => contract.criteria.filter(({ priority }) => priority !== 'could');

/** The judge does not write checks for extras, so that nobody fails on them. */
const judged = (contract: Contract): Contract => ({ ...contract, criteria: required(contract) });

function absorb(state: RunState, event: PolicyEvent): RunState {
  if (event.type === 'message') return state.input.ask && event.message.kind === 'answer' ? answered(state, event.message.body) : state;
  if (event.type !== 'settled' || event.outcome.status === 'cancelled') return state;
  const { action, outcome, model } = event;
  const [area] = action.key.split('/');
  const contract = agreed(state);
  switch (area) {
    case 'contract':
      return { ...state, contract: reduceContract(state.contract, state.input.goal, action.key, outcome, model) };
    case 'before': {
      const results = outcome.status === 'ok' ? (outcome.value as CheckReport).results : [];
      const red = notPassed(state.input.gates, results).map(({ id }) => id);
      return { ...state, before: { green: state.input.gates.filter(({ id }) => !red.includes(id)), red } };
    }
    case 'judge':
      return contract ? { ...state, judge: reduceJudge(state.judge, judged(contract), action.key, outcome, model) } : state;
    case 'accept': {
      const about = product(state);
      if (!state.acceptance || !about || !action.key.startsWith(`${about.id}/`)) return state;
      return { ...state, acceptance: reduceExam(state.acceptance, about, action.key.slice(about.id.length + 1), outcome) };
    }
    case 'deliver': {
      const { commit, branch } = action.input as DeliverInput;
      return { ...state, delivered: { commit, branch, ...(outcome.status === 'failed' ? { error: outcome.error } : {}) } };
    }
    default: {
      const leaf = state.leaves.at(-1);
      return leaf ? { ...state, leaves: [...state.leaves.slice(0, -1), reduceLeaf(leaf, event)] } : state;
    }
  }
}

/** Steps that need no action of their own. */
function advance(state: RunState): RunState {
  const { input, judge, before, acceptance } = state;
  if (state.verdict) return state;
  if (state.contract.at === 'failed') return { ...state, verdict: { status: 'blocked', reason: state.contract.reason } };
  if (state.contract.at === 'ready' && state.contract.contract.questions.length > 0 && !input.ask) return advance(answered(state, {}));
  const contract = agreed(state);
  if (!contract || judge.at !== 'ready' || !before) return state;

  const leaf = state.leaves.at(-1);
  if (!leaf) return { ...state, leaves: [startLeaf(leafSpec(state, contract), input.base)] };
  if (leaf.stage.at === 'waiting') {
    const { wrong } = leaf.stage;
    if (judgeName(judge.version) === leaf.spec.judge && judge.checks.some(({ id }) => wrong.some((entry) => entry.id === id))) return { ...state, judge: correctJudge(judge, wrong) };
    const { proof } = leafSpec(state, contract);
    return { ...state, leaves: [...state.leaves.slice(0, -1), resumeLeaf(leaf, judgeName(judge.version), proof)] };
  }
  if (leaf.stage.at === 'stuck') {
    return { ...state, verdict: { status: candidate(state) ? 'partial' : 'blocked', reason: leaf.stage.reason } };
  }
  if (leaf.stage.at !== 'proven') return state;

  if (!acceptance) return { ...state, acceptance: NEW_EXAM };
  const result = acceptance.stage;
  if (result.at === 'passed') {
    return { ...state, verdict: { status: 'succeeded', reason: `all ${String(required(contract).length)} criteria hold` } };
  }
  if (result.at === 'unjudged') return { ...state, verdict: { status: 'partial', reason: result.reason } };
  if (result.at !== 'failed') return state;
  const rejected = [...state.rejected, result.failure];
  if (rejected.length >= ACCEPTANCES || state.rejected.some(({ signature }) => signature === result.failure.signature)) {
    return { ...state, rejected, verdict: { status: 'partial', reason: `the acceptance still finds: ${result.failure.text}` } };
  }
  const { acceptance: _, ...rest } = state;
  const next = { ...rest, rejected };
  return { ...next, leaves: [...state.leaves, startLeaf(leafSpec(next, contract), input.base, provenCommit(leaf))] };
}

function answered(state: RunState, body: unknown): RunState {
  if (state.contract.at !== 'ready' || state.contract.contract.questions.length === 0) return state;
  const given = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const texts = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const { contract, changed } = answer(state.contract.contract, texts);
  // The criteria were written for the defaults. Another answer needs other criteria.
  return { ...state, contract: changed ? { at: 'write', tries: 0, answers: contract.decisions } : { at: 'ready', contract } };
}

function leafSpec(state: RunState, contract: Contract): LeafSpec {
  const checks = state.judge.at === 'ready' ? state.judge.checks : [];
  const must = required(contract);
  const extras = contract.criteria.filter(({ priority }) => priority === 'could').map(({ text }) => `Optional, only if it is cheap: ${text}`);
  const found = state.rejected.at(-1);
  return {
    id: `build-${String(state.rejected.length + 1)}`,
    goal: found
      ? `${contract.goal}\n\nThis is built already. An examination of the product found the following, and your task is to put it right without breaking the rest:\n${found.text}`
      : contract.goal,
    criteria: must.map(({ id, text }) => ({ id, text })),
    scope: ['**', ...contract.tests],
    forbidden: contract.forbidden,
    interfaces: contract.interfaces,
    decisions: [...contract.decisions, ...contract.outOfScope.map((text) => `Not part of this: ${text}`), ...extras],
    proof: [...(state.before?.green ?? []), ...checks],
    judge: judgeName('version' in state.judge ? state.judge.version : 1),
    // Where no machine decides, more eyes have to.
    risk: must.some(({ id, proof }) => proof === 'machine' && !checks.some(({ criterion }) => criterion === id)) ? 'high' : 'normal',
  };
}

/** The last commit that a whole examination has let through. */
export function candidate({ leaves }: RunState): string | undefined {
  return leaves.map(provenCommit).findLast((commit) => commit !== undefined);
}

function product(state: RunState): Subject | undefined {
  const leaf = state.leaves.at(-1);
  const [commit, contract] = [leaf && provenCommit(leaf), agreed(state)];
  if (!leaf || !commit || !contract) return undefined;
  return {
    id: `accept/${String(state.rejected.length + 1)}`,
    brief: { ...leaf.spec, goal: contract.goal },
    commit,
    base: state.input.base,
    proof: leaf.spec.proof,
    ...(leaf.spec.judge ? { judge: leaf.spec.judge } : {}),
    angles: ['behaviour', 'request'],
    hints: [],
    authors: [...new Set(state.leaves.flatMap(authorsOf))],
  };
}

function wanted(state: RunState): readonly Action[] {
  const { input, contract, before, judge, acceptance } = state;
  const { estimates } = input;
  const looking: Action[] = before ? [] : [{
    key: 'before/gates',
    kind: 'check',
    slot: 'check',
    input: { commit: input.base, commands: input.gates },
  }];
  const settled = agreed(state);
  if (!settled) return [...looking, ...contractActions(contract, input.goal, input.base, estimates.look)];
  if (judge.at !== 'ready') return [...looking, ...judgeActions(judge, judged(settled), input.base, estimates.work, estimates.look)];
  const about = acceptance && product(state);
  if (about) return examActions(acceptance, about, estimates.look);
  const leaf = state.leaves.at(-1);
  return leaf ? leafActions(leaf, estimates) : looking;
}

function decide(state: RunState, view: PolicyView): Decision {
  if (state.verdict) return end(state, state.verdict);
  if (state.contract.at === 'ready' && !agreed(state)) {
    return { actions: state.before ? [] : wanted(state), wakes: [{ kind: 'answer', why: 'the questions about the goal are answered' }] };
  }
  const actions = wanted(state);
  const starved = actions.length > 0 && view.running.size === 0 &&
    actions.every(({ model }) => model && !view.budget.fits(model.estimate, model.purpose));
  if (starved) {
    return end(state, { status: candidate(state) ? 'partial' : 'blocked', reason: 'the limits of this run are reached' });
  }
  return { actions };
}

/** What was proven is handed over, however the run ends. */
function end(state: RunState, { status, reason }: { status: EndStatus; reason: string }): Decision {
  const commit = candidate(state);
  if (commit && !state.delivered) {
    const input: DeliverInput = { commit, branch: `ultra/${state.runId}` };
    return { actions: [{ key: 'deliver/branch', kind: 'deliver', slot: 'light', input }] };
  }
  if (state.delivered?.error) return { actions: [], finish: { status: 'blocked', reason: `the result could not be handed over: ${state.delivered.error}` } };
  return { actions: [], finish: { status, reason } };
}

export interface Standing {
  readonly criterion: ContractCriterion;
  /** `checked`: by a machine, `reviewed`: only by a reader, `yours`: the user has to look. */
  readonly state: 'checked' | 'reviewed' | 'yours' | 'open';
  readonly evidence: readonly string[];
}

/** Criterion by criterion: what is known, and from whom. */
export function standing(state: RunState): readonly Standing[] {
  const contract = agreed(state);
  if (!contract) return [];
  const leaf = state.leaves.findLast((entry) => provenCommit(entry) !== undefined);
  const accepted = state.acceptance?.stage.at === 'passed';
  return contract.criteria.map((criterion): Standing => {
    const evidence = [...(state.acceptance?.evidence ?? []), ...(leaf?.evidence ?? [])]
      .filter((entry) => entry.criterion === criterion.id)
      .map((entry) => entry.evidence);
    const checks = (leaf?.spec.proof ?? []).filter((proof) => proof.criterion === criterion.id);
    if (criterion.proof === 'human') return { criterion, state: 'yours', evidence };
    if (!accepted || criterion.priority === 'could') return { criterion, state: 'open', evidence };
    return { criterion, state: checks.length > 0 ? 'checked' : 'reviewed', evidence: [...checks.map(({ command }) => command), ...evidence] };
  });
}
