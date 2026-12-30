/**
 * A whole run: contract, judge, building, acceptance, delivery.
 *
 * A pure policy for the engine. Only one place in it says `succeeded`: after an
 * examination of the finished product against the contract and the request.
 */

import type { Action, Decision, EndStatus, Policy, PolicyEvent, PolicyView, SettledOutcome } from '../engine/index.js';
import { askPrompt, digest, NARRATOR } from './ask.js';
import { answer, contractActions, NEW_CONTRACT, reduceContract, rewrite } from './contract.js';
import { examActions, NEW_EXAM, notPassed, reduceExam, type CheckInput, type LookInput, type Subject } from './exam.js';
import { correctJudge, judgeActions, judgeName, NEW_JUDGE, reduceJudge } from './judge.js';
import { authorsOf } from './leaf.js';
import { agreed, candidate, judged, required, type AwaitInput, type DeliverInput, type RunInput, type RunState } from './state.js';
import { CLERK, parseChange, requestWith, steerPrompt } from './steer.js';
import { guided, NO_APPROACH } from './strategies.js';
import { disputed, growTree, hear, leavesOf, planning, reduceTree, refreshed, reopen, resumed, rootOf, startTree, strategyOf, treeActions, type Ground } from './tree.js';
import type { PlanDecision } from './plan.js';
import type { CheckReport } from './types.js';

/** The product is examined this often before the run ends as `partial`. */
const ACCEPTANCES = 3;
const STEER_TRIES = 3;
/** How often the user's command is asked whether it is time. */
const AWAIT_MS = 60_000;

export const runPolicy: Policy<RunState | undefined> = {
  initial: undefined,
  reduce(state, event) {
    if (event.type === 'created') {
      return {
        runId: event.runId,
        input: event.input as RunInput,
        contract: NEW_CONTRACT,
        judge: NEW_JUDGE,
        words: [],
        steers: [],
        said: [],
        changes: [],
        asks: [],
        wrong: [],
        heard: 0,
        rejected: [],
        voided: 0,
      };
    }
    return state && advance(absorb(state, event));
  },
  decide: (state, view) => decide(state!, view),
};

function absorb(state: RunState, event: PolicyEvent): RunState {
  if (event.type === 'message') return told(state, event);
  if (event.type !== 'settled' || event.outcome.status === 'cancelled') return state;
  const { action, outcome, model } = event;
  const [area] = action.key.split('/');
  const contract = agreed(state);
  switch (area) {
    case 'contract':
      return { ...state, contract: reduceContract(state.contract, requestWith(state.input.goal, state.words), action.key, outcome, model) };
    case 'await': {
      const { commit } = (outcome.status === 'ok' ? outcome.value : {}) as { commit?: string };
      return { ...state, begun: true, input: commit ? { ...state.input, base: commit } : state.input };
    }
    case 'steer':
      return steered(state, action.key, outcome);
    case 'ask': {
      const said = outcome.status === 'ok' ? String(outcome.value).trim() : `No model could answer that: ${outcome.error}`;
      return { ...state, asks: state.asks.map((entry, index) => (action.key === askKey(index) ? { ...entry, answer: said } : entry)) };
    }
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
      const n = (state.delivered?.n ?? 0) + 1;
      // The name may have been taken by somebody else.
      return { ...state, delivered: outcome.status === 'failed' ? { n, commit, branch, error: outcome.error } : { n, commit, ...(outcome.value as { branch: string }) } };
    }
    default: {
      const ground = groundOf(state);
      if (!state.tree || !ground) return state;
      const tree = reduceTree(state.tree, event, ground);
      const found = tree.amendments.slice(state.tree.amendments.length).filter(({ contract: about }) => about).map(({ said, truth, evidence }) => ({
        id: 'contract',
        reason: `the contract said "${said}". That is not true. Now it says "${truth}", shown by ${evidence.join(' ; ')}. Correct every check that relies on the old statement.`,
      }));
      return { ...state, tree, ...(found.length > 0 ? { wrong: [...state.wrong, ...found] } : {}) };
    }
  }
}

/* -------------------------------------------------------------- the user -- */

const askKey = (index: number): string => `ask/${String(index + 1)}`;
const steerKey = ({ words, steers }: RunState): string => `steer/${String(words.length - steers.length + 1)}-${String((steers[0]?.tries ?? 0) + 1)}`;

function told(state: RunState, event: Extract<PolicyEvent, { type: 'message' }>): RunState {
  const { message: { kind, body }, at } = event;
  switch (kind) {
    case 'answer':
      return answered(state, body);
    case 'ask': {
      const { question, story } = (body ?? {}) as Record<string, unknown>;
      return typeof question === 'string' ? { ...state, asks: [...state.asks, { question, story: typeof story === 'string' ? story : '' }] } : state;
    }
    case 'steer': {
      if (typeof body !== 'string' || body.trim() === '') return state;
      const text = body.trim();
      // The words join the request either way; the board remembers when they were said and what became of them.
      const known = agreed(state);
      const next = {
        ...revived(state, true),
        words: [...state.words, text],
        said: [...state.said, { text, at, state: known ? ('pending' as const) : ('applied' as const) }],
      };
      // As long as nobody works with the contract, it is simply written again.
      return known ? { ...next, steers: [...state.steers, { text, tries: 0 }] } : { ...next, contract: rewrite(state.contract) };
    }
    case 'stop':
      return { ...state, halted: true };
    case 'resume':
      return state.verdict?.status === 'succeeded' ? state : { ...revived(state, false), go: true };
    default:
      return state;
  }
}

/** A run that had ended goes on, and one that was about to end has to look again. */
function revived(state: RunState, examineAgain: boolean): RunState {
  const { verdict, halted: _, acceptance, ...rest } = state;
  const { delivered, rejected, contract, tree } = state;
  const found = rejected.at(-1)?.text;
  const stuck = tree && rootOf(tree).state.at === 'stuck' ? verdict?.reason : undefined;
  const open = verdict && verdict.status !== 'succeeded' ? (stuck ?? found) : undefined;
  return {
    ...rest,
    // Not tried again by itself: the reason was not on our side.
    ...(delivered?.error ? { delivered: { ...delivered, commit: '' } } : {}),
    ...(contract.at === 'failed' ? { contract: rewrite(contract) } : {}),
    ...(acceptance && !verdict && !examineAgain ? { acceptance } : {}),
    ...(verdict ? { rejected: [], voided: state.voided + rejected.length + 1 } : acceptance && examineAgain ? { voided: state.voided + 1 } : {}),
    ...(tree && open ? { tree: hear(tree, `The run had ended, and the user wants it to go on. It had ended because of this:\n${open}`, true) } : {}),
  };
}

function steered(state: RunState, key: string, outcome: SettledOutcome): RunState {
  const [steer, ...steers] = state.steers;
  const contract = agreed(state);
  if (!steer || !contract || state.contract.at !== 'ready' || key !== steerKey(state)) return state;
  const change = outcome.status === 'ok' ? parseChange(String(outcome.value), contract) : undefined;
  if (!change && steer.tries + 1 < STEER_TRIES) return { ...state, steers: [{ ...steer, tries: steer.tries + 1 }, ...steers] };
  // Whatever a model makes of it, everybody gets the words themselves.
  const next = change?.contract ?? contract;
  const different = change?.different ?? [];
  // What became of the words, for the board: the contract has taken them in now.
  // The oldest words still waiting are the ones this step was about.
  const how = different.length > 0 ? ('applied' as const) : outcome.status === 'ok' ? ('noted' as const) : ('rejected' as const);
  const why = outcome.status === 'ok' ? undefined : outcome.error;
  const waiting = state.said.findIndex((record) => record.state === 'pending');
  const said = state.said.map((record, index) =>
    index === waiting ? { ...record, state: how, ...(why === undefined ? {} : { reason: why }) } : record,
  );
  // A steer that changes what has to be true invalidates every default that
  // was taken for an open question: the assumptions under which it was taken
  // no longer hold. The user's words are part of the request from now on.
  const kept = next.decisions.filter((text) => !/ \(default\)$/u.test(text));
  const decided = { ...next, goal: requestWith(state.input.goal, state.words), decisions: [...kept, `The user said later: ${steer.text}`] };
  const news = `The user says: "${steer.text}"${different.length > 0 ? `\n\nThis changes what has to be true:\n${different.join('\n')}\n\nChange the plan accordingly, merged work included.` : '\n\nThis changes nothing about what has to be true. Change the plan if it changes the way there.'}`;
  const landed: RunState = {
    ...state,
    steers,
    said,
    contract: { ...state.contract, contract: decided },
    changes: [...state.changes, ...(different.length > 0 ? different : [`noted: ${steer.text}`])],
    wrong: different.length === 0 ? state.wrong : [...state.wrong, {
      id: 'contract',
      reason: `the user has changed what has to be true: ${different.join('; ')}. Write checks for what is new, correct those of changed criteria, and leave out those of criteria that are gone.`,
    }],
  };
  const ground = groundOf(landed);
  return landed.tree && ground ? { ...landed, tree: refreshed(hear(landed.tree, news, different.length > 0), ground) } : landed;
}

/* ----------------------------------------------------------------- steps -- */

function groundOf(state: RunState): Ground | undefined {
  const contract = agreed(state);
  if (!contract || !state.bench) return undefined;
  const { judge, checks, heard } = state.bench;
  const unseen = state.input.without?.includes('hidden-checks') === true;
  const binding = checks.filter(({ criterion, hidden }) => contract.criteria.some(({ id }) => id === criterion) && !(unseen && hidden));
  const shaky = state.wrong.length > heard || state.steers.length > 0 || onlyPlans(state);
  return { contract, must: required(contract), judge, checks: binding, approach: state.input.approach ?? NO_APPROACH, ...(shaky ? { shaky } : {}) };
}

const onlyPlans = ({ input, go }: RunState): boolean => input.planOnly === true && go !== true;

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
  const initialDecisions: readonly PlanDecision[] = before?.red.length > 0 && input.allowRedBaseline
    ? [{ id: 'red-baseline', text: 'Proceed despite a red baseline', reason: 'Pre-existing red tests are not a blocker: the user passed --allow-red-baseline.', area: 'root' }]
    : [];
  if (!state.tree) return advance({ ...state, tree: startTree(input.base, before.green, input.without, initialDecisions) });
  if (state.wrong.length > state.heard && judge.at === 'ready') {
    return advance({ ...state, heard: state.wrong.length, judge: correctJudge(judge, state.wrong.slice(state.heard)), tree: refreshed(state.tree, ground) });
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
  // The user has said something, or the checks for it are not written yet.
  const settled = state.steers.length === 0 && state.wrong.length === state.bench!.heard && judge.at === 'ready';
  if (onlyPlans(state) && settled && !planning(tree)) return { ...state, tree, verdict: { status: 'stopped', reason: 'the plan is ready and nothing has been built yet' } };
  if (root.state.at === 'stuck') {
    const found = state.rejected.at(-1);
    const reason = found ? `the acceptance still finds: ${found.text}\n\nNobody could mend it: ${root.state.reason}` : root.state.reason;
    return { ...state, tree, verdict: { status: tree.green === input.base ? 'blocked' : 'partial', reason } };
  }
  if (root.state.at !== 'done') return tree === state.tree ? state : { ...state, tree };

  if (!acceptance) return { ...state, tree, ...(settled ? { acceptance: NEW_EXAM } : {}) };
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
  const { n } = state.contract;
  const given = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const texts = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const { contract, changed } = answer(state.contract.contract, texts);
  // The criteria were written for the defaults. Another answer needs other criteria.
  return { ...state, contract: changed ? rewrite(state.contract, contract.decisions) : { at: 'ready', n, contract } };
}

function product(state: RunState): Subject | undefined {
  const { tree, input, rejected, voided } = state;
  const ground = groundOf(state);
  if (!tree || !ground) return undefined;
  const { contract, must, checks, judge } = ground;
  return {
    id: `accept/${String(rejected.length + voided + 1)}`,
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
    angles: input.without?.includes('reviews') ? [] : ['behaviour', 'request'],
    hints: [],
    authors: [...new Set(leavesOf(tree).flatMap(authorsOf))],
  };
}

/** What has to happen next, with the instructions that fit the kind of work. */
function wanted(state: RunState): readonly Action[] {
  const { when, approach } = state.input;
  if (when !== undefined && !state.begun) {
    const input: AwaitInput = { command: when, everyMs: AWAIT_MS };
    return [{ key: 'await/1', kind: 'await', slot: 'light', input }];
  }
  const steps = stepsOf(state);
  return approach ? steps.map((action) => guided(action, approach, (id) => state.tree && strategyOf(state.tree, id))) : steps;
}

function stepsOf(state: RunState): readonly Action[] {
  const { input, contract, before, judge, acceptance } = state;
  const { estimates } = input;
  const looking: Action[] = before ? [] : [{
    key: 'before/gates',
    kind: 'check',
    slot: 'check',
    input: { commit: input.base, commands: input.gates },
  }];
  const settled = agreed(state);
  if (!settled) return [...looking, ...contractActions(contract, requestWith(input.goal, state.words), input.base, estimates.look)];
  const ground = groundOf(state);
  // While a check is being corrected, everybody else goes on.
  const building = state.tree && ground && !acceptance ? treeActions(state.tree, ground, estimates) : [];
  if (judge.at !== 'ready') return [...looking, ...judgeActions(judge, judged(settled), input.base, estimates.work, estimates.look), ...building];
  const about = acceptance && product(state);
  if (about) return examActions(acceptance, about, estimates.look);
  return [...looking, ...building];
}

/** Everything that is proven about the result and that a machine can repeat. */
export function repeatable(state: RunState): CheckInput | undefined {
  const commit = candidate(state);
  const about = commit ? product(state) : undefined;
  if (!commit || !about) return undefined;
  const { passing } = state.tree!;
  // Checks of the judge that never passed prove nothing. The report says so.
  const commands = about.proof.filter(({ id, judged: ofJudge }) => ofJudge !== true || passing.includes(id));
  return { commit, commands: [...new Map(commands.map((command) => [command.id, command])).values()], judge: about.judge! };
}

/** What the user waits for. It never holds up the work, and the work never holds it up. */
function talking(state: RunState): readonly Action[] {
  const { input, tree, steers } = state;
  const commit = tree?.green ?? input.base;
  const look = (key: string, role: string, text: LookInput, urgent: boolean): Action => ({
    key,
    kind: 'look',
    slot: 'agent',
    priority: 4,
    input: text,
    ...(urgent ? { urgent } : {}),
    model: { role, purpose: 'prove', estimate: input.estimates.look },
  });
  const contract = agreed(state);
  return [
    ...state.asks.flatMap((ask, index) => (ask.answer === undefined ? [look(askKey(index), 'narrator', { commit, system: NARRATOR, prompt: askPrompt(digest(state), ask) }, true)] : [])),
    ...(contract && steers[0] ? [look(steerKey(state), 'planner', { commit, system: CLERK, prompt: steerPrompt(contract, steers[0].text) }, false)] : []),
  ];
}

function decide(state: RunState, view: PolicyView): Decision {
  const halted = view.stopping || state.halted;
  // A question that the budget cannot pay for is not worth a run that never ends.
  const talk = view.stopping ? [] : talking(state).filter(({ key, model }) => view.running.has(key) || view.budget.fits(model!.estimate, 'prove'));
  if (halted || state.verdict) {
    const answers = talk.filter(({ urgent }) => urgent);
    if (answers.length > 0) return { actions: answers };
    return end(state, halted ? { status: 'stopped', reason: 'stopped by the user' } : state.verdict!);
  }
  // A pre-existing red baseline is not a blocker only when the user said so.
  if ((state.before?.red.length ?? 0) > 0 && !state.input.allowRedBaseline) {
    return end(state, { status: 'blocked', reason: 'the project is already red (npm run test); fix it first or pass --allow-red-baseline' });
  }
  if (state.contract.at === 'ready' && !agreed(state)) {
    return { actions: [...talk, ...(state.before ? [] : wanted(state))], wakes: [{ kind: 'answer', why: 'the questions about the goal are answered' }] };
  }
  const work = wanted(state);
  const actions = [...talk, ...work];
  const starved = work.length > 0 && talk.length === 0 && view.running.size === 0 &&
    work.every(({ model }) => model && !view.budget.fits(model.estimate, model.purpose));
  if (starved) {
    return end(state, { status: candidate(state) ? 'partial' : 'blocked', reason: 'the limits of this run are reached' });
  }
  const keys = new Set(actions.map(({ key }) => key));
  // Work on a task that the planner has taken back.
  const cancel = [...view.running].filter((key) => /^(?:contract|build|plan|merge|rethink|accept)\//u.test(key) && !keys.has(key));
  return { actions, cancel };
}

/** What was proven is handed over, however the run ends. */
function end(state: RunState, { status, reason }: { status: EndStatus; reason: string }): Decision {
  const commit = candidate(state);
  if (commit && state.delivered?.commit !== commit) {
    const input: DeliverInput = { commit, branch: `ultra/${state.runId}` };
    return { actions: [{ key: `deliver/${String((state.delivered?.n ?? 0) + 1)}`, kind: 'deliver', slot: 'light', input }] };
  }
  if (state.delivered?.error) return { actions: [], finish: { status: 'blocked', reason: `the result could not be handed over: ${state.delivered.error}` } };
  return { actions: [], finish: { status, reason } };
}
