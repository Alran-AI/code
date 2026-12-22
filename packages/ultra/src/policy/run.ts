/**
 * A whole run: contract, judge, building, acceptance, delivery.
 *
 * A pure policy for the engine. Only one place in it says `succeeded`: after an
 * examination of the finished product against the contract and the request.
 */

import type { Action, Decision, EndStatus, Policy, PolicyEvent, PolicyView } from '../engine/index.js';
import { answer, contractActions, NEW_CONTRACT, reduceContract, type Contract, type ContractCriterion, type ContractState } from './contract.js';
import { examActions, NEW_EXAM, notPassed, reduceExam, type Exam, type Subject } from './exam.js';
import { correctJudge, judgeActions, judgeName, NEW_JUDGE, reduceJudge, type JudgeCheck, type JudgeState } from './judge.js';
import type { Failure } from './ladder.js';
import { authorsOf, type Estimates } from './leaf.js';
import { amended, type Amendment } from './rethink.js';
import { disputed, growTree, leavesOf, reduceTree, refreshed, reopen, resumed, rootOf, startTree, treeActions, type Ground, type Tree } from './tree.js';
import type { CheckReport, ProofCommand } from './types.js';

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
  /** The last checks that were ready. They apply while the judge corrects one. */
  readonly bench?: { readonly judge: string; readonly checks: readonly JudgeCheck[]; readonly heard: number };
  /** Corrections of the contract that the judge has been told. */
  readonly heard: number;
  /** Planning, building and merging, from the moment the judge is ready. */
  readonly tree?: Tree;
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
        heard: 0,
        rejected: [],
      };
    }
    return state && advance(absorb(state, event));
  },
  decide: (state, view) => decide(state!, view),
};

/** The contract everybody works with, once nothing in it is open any more. */
export function agreed({ contract, tree }: RunState): Contract | undefined {
  return contract.at === 'ready' && contract.contract.questions.length === 0 ? amended(contract.contract, tree?.amendments ?? []) : undefined;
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
      const ground = groundOf(state);
      return state.tree && ground ? { ...state, tree: reduceTree(state.tree, event, ground) } : state;
    }
  }
}

function groundOf(state: RunState): Ground | undefined {
  const contract = agreed(state);
  if (!contract || !state.bench) return undefined;
  const { judge, checks, heard } = state.bench;
  return { contract, must: required(contract), judge, checks, ...(corrections(state).length > heard ? { shaky: true } : {}) };
}

/** What the contract said and what turned out to be different. */
const corrections = ({ tree }: RunState): readonly Amendment[] => (tree?.amendments ?? []).filter(({ contract }) => contract);

/** Steps that need no action of their own. */
function advance(state: RunState): RunState {
  const { input, judge, before, acceptance } = state;
  if (state.verdict) return state;
  if (state.contract.at === 'failed') return { ...state, verdict: { status: 'blocked', reason: state.contract.reason } };
  if (state.contract.at === 'ready' && state.contract.contract.questions.length > 0 && !input.ask) return advance(answered(state, {}));
  const contract = agreed(state);
  if (!contract || !before) return state;
  if (judge.at === 'ready' && state.bench?.checks !== judge.checks) {
    const bench = { judge: judgeName(judge.version), checks: judge.checks, heard: state.heard };
    const next = { ...state, bench };
    if (!state.tree) return advance(next);
    // With other checks, what passed before says nothing.
    const tree = state.heard > (state.bench?.heard ?? 0) ? { ...state.tree, passing: [] } : state.tree;
    return advance({ ...next, tree: refreshed(tree, groundOf(next)!) });
  }
  const ground = groundOf(state);
  if (!ground) return state;
  if (!state.tree) return advance({ ...state, tree: startTree(input.base, before.green) });
  const wrong = corrections(state);
  if (wrong.length > state.heard && judge.at === 'ready') {
    const problems = wrong.slice(state.heard).map(({ said, truth, evidence }) => ({
      id: 'contract',
      reason: `the contract said "${said}". That is not true. Now it says "${truth}", shown by ${evidence.join(' ; ')}. Correct every check that relies on the old statement.`,
    }));
    return advance({ ...state, heard: wrong.length, judge: correctJudge(judge, problems), tree: refreshed(state.tree, ground) });
  }
  const tree = growTree(state.tree, ground);
  const dispute = disputed(tree);
  if (dispute && judge.at === 'ready') {
    const wrong = judge.checks.filter(({ id }) => dispute.wrong.some((entry) => entry.id === id)).map(({ id }) => id);
    if (dispute.judge === ground.judge && wrong.length > 0) {
      const passing = tree.passing.filter((id) => !wrong.includes(id));
      return { ...state, tree: { ...tree, passing }, judge: correctJudge(judge, dispute.wrong) };
    }
    return advance({ ...state, tree: resumed(tree, dispute.id, ground) });
  }
  const root = rootOf(tree);
  if (root.state.at === 'stuck') {
    const found = state.rejected.at(-1);
    const reason = found ? `the acceptance still finds: ${found.text}\n\nNobody could mend it: ${root.state.reason}` : root.state.reason;
    return { ...state, tree, verdict: { status: tree.green === input.base ? 'blocked' : 'partial', reason } };
  }
  if (root.state.at !== 'done') return tree === state.tree ? state : { ...state, tree };

  if (!acceptance) return { ...state, tree, acceptance: NEW_EXAM };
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
  return advance({ ...rest, rejected, tree: reopen(tree, result.failure.text, rejected.length > 1) });
}

function answered(state: RunState, body: unknown): RunState {
  if (state.contract.at !== 'ready' || state.contract.contract.questions.length === 0) return state;
  const given = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const texts = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const { contract, changed } = answer(state.contract.contract, texts);
  // The criteria were written for the defaults. Another answer needs other criteria.
  return { ...state, contract: changed ? { at: 'write', tries: 0, answers: contract.decisions } : { at: 'ready', contract } };
}

/** The last commit where everything that was put together was proven together. */
export function candidate({ tree, input }: RunState): string | undefined {
  return tree && tree.green !== input.base ? tree.green : undefined;
}

function product(state: RunState): Subject | undefined {
  const { tree, input, rejected } = state;
  const ground = groundOf(state);
  if (!tree || !ground) return undefined;
  const { contract, must, checks, judge } = ground;
  return {
    id: `accept/${String(rejected.length + 1)}`,
    brief: {
      goal: contract.goal,
      criteria: must.map(({ id, text }) => ({ id, text })),
      scope: ['**'],
      interfaces: contract.interfaces,
      decisions: [
        ...contract.decisions,
        ...tree.decisions.map(({ id, text }) => `${id}: ${text}`),
        ...contract.outOfScope.map((text) => `Not part of this: ${text}`),
      ],
    },
    commit: tree.green,
    base: input.base,
    proof: [...tree.holds, ...checks],
    judge,
    angles: ['behaviour', 'request'],
    hints: [],
    authors: [...new Set(leavesOf(tree).flatMap(authorsOf))],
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
  const ground = groundOf(state);
  // While a check is being corrected, everybody else goes on.
  const building = state.tree && ground && !acceptance ? treeActions(state.tree, ground, estimates) : [];
  if (judge.at !== 'ready') return [...looking, ...judgeActions(judge, judged(settled), input.base, estimates.work, estimates.look), ...building];
  const about = acceptance && product(state);
  if (about) return examActions(acceptance, about, estimates.look);
  return [...looking, ...building];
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
  const keys = new Set(actions.map(({ key }) => key));
  // Work on a task that the planner has taken back.
  const cancel = [...view.running].filter((key) => /^(?:build|plan|merge|rethink)\//u.test(key) && !keys.has(key));
  return { actions, cancel };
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
  const seen = state.tree ? leavesOf(state.tree).flatMap(({ evidence }) => evidence) : [];
  const accepted = state.acceptance?.stage.at === 'passed';
  return contract.criteria.map((criterion): Standing => {
    const evidence = [...(state.acceptance?.evidence ?? []), ...seen]
      .filter((entry) => entry.criterion === criterion.id)
      .map((entry) => entry.evidence);
    const checks = state.judge.checks.filter((proof) => proof.criterion === criterion.id);
    if (criterion.proof === 'human') return { criterion, state: 'yours', evidence };
    if (!accepted || criterion.priority === 'could') return { criterion, state: 'open', evidence };
    return { criterion, state: checks.length > 0 ? 'checked' : 'reviewed', evidence: [...checks.map(({ command }) => command), ...evidence] };
  });
}
