/**
 * The living tree: areas with planners, leaves with workers, one line of merges.
 *
 * Everything that can be built at the same time is. A result counts for the
 * others only after it was put together with what is there and checked again;
 * `green` is the last commit for which that is true, and the only place where new
 * work starts. Whatever happens on the way goes back to the planner of the area,
 * who may cut the rest differently.
 */

import type { Action, SettledOutcome } from '../engine/index.js';
import { decisionText, type Contract, type ContractCriterion } from './contract.js';
import { checkFailure, notPassed, type CheckInput, type LookInput } from './exam.js';
import type { JudgeCheck } from './judge.js';
import { leafActions, provenCommit, reduceLeaf, resumeLeaf, startLeaf, type Estimates, type LeafState, type Settled, type WrongCheck } from './leaf.js';
import { overlap, parsePlan, PLANNER, planPrompt, ROOT, type PlanChange, type PlanDecision, type Task } from './plan.js';
import { OUTSIDER, parseInsight, rethinkPrompt, statements, type Amendment, type Insight } from './rethink.js';
import { writesOf, type Approach } from './strategies.js';
import type { CheckReport, LeafSpec, Omission, ProofCommand } from './types.js';

export interface CombineInput {
  /** The result has this commit as its only parent. */
  readonly head: string;
  readonly commit: string;
  readonly message: string;
}

export type CombineResult =
  | { readonly status: 'combined'; readonly commit: string; readonly files: readonly string[] }
  | { readonly status: 'conflict'; readonly files: readonly string[] };

export type NodeState =
  /** `carry`: it was built before, and has to be fitted to what is there now. */
  | { readonly at: 'waiting'; readonly carry?: string }
  /** `rival`: a second worker who tries another way, once several attempts have failed. */
  | { readonly at: 'building'; readonly leaf: LeafState; readonly rival?: LeafState }
  | { readonly at: 'merged'; readonly commit: string }
  | { readonly at: 'stuck'; readonly reason: string }
  | { readonly at: 'dropped'; readonly reason: string };

export interface LeafNode {
  readonly task: Task;
  readonly area: string;
  /** Grows with every new start, so that no key is ever used twice. */
  readonly generation: number;
  /** How often it did not fit to the rest. */
  readonly clashes: number;
  readonly state: NodeState;
  /** What was built for this task before. */
  readonly past: readonly LeafState[];
}

export interface AreaNode {
  readonly id: string;
  readonly parent?: string;
  readonly task?: Task;
  /** Questions to the planner so far, unusable answers included. */
  readonly asked: number;
  /** Answers since something was merged here. */
  readonly idle: number;
  readonly news: readonly News[];
  readonly state:
    /** Its planner has not been asked yet. */
    | { readonly at: 'new' }
    | { readonly at: 'asking'; readonly tries: number; readonly news: readonly News[]; readonly first: boolean }
    | { readonly at: 'open' }
    | { readonly at: 'done' }
    | { readonly at: 'stuck'; readonly reason: string };
}

interface News {
  readonly text: string;
  readonly urgent: boolean;
  /** Something has to be built because of it, even if no planner says what. */
  readonly must?: boolean;
}

export interface Tree {
  readonly areas: readonly AreaNode[];
  readonly leaves: readonly LeafNode[];
  readonly decisions: readonly PlanDecision[];
  readonly green: string;
  /** Commands that were green and have to stay it: the project's own, and the proof of every merged leaf. */
  readonly holds: readonly ProofCommand[];
  /** Checks of the judge that pass on `green`. */
  readonly passing: readonly string[];
  /** Files that merged leaves changed. */
  readonly touched: readonly string[];
  /** What workers noticed about the project. */
  readonly notes: readonly string[];
  readonly without?: readonly Omission[];
  /** Proven leaves, in the order they were finished. */
  readonly queue: readonly string[];
  /** Tasks that nobody could solve. Somebody from outside looks at one after the other. */
  readonly riddles: readonly Riddle[];
  /** How many were looked at before. */
  readonly solved: number;
  /** What everybody was told, and what turned out to be true instead. */
  readonly amendments: readonly Amendment[];
  /** What only the user can know, from the last look from outside. */
  readonly question?: string;
  readonly merge?: { readonly id: string; readonly commit?: string; readonly files: readonly string[]; readonly tries: number };
}

export interface Riddle {
  /** The area that hears about it. */
  readonly area: string;
  /** What failed, and how. */
  readonly story: string;
  readonly must?: boolean;
  readonly tries: number;
  readonly insight?: Insight;
}

/** What the tree stands on. It changes only when the judge corrects a check. */
export interface Ground {
  readonly contract: Contract;
  readonly must: readonly ContractCriterion[];
  readonly checks: readonly JudgeCheck[];
  readonly judge: string;
  /** How the work is done. */
  readonly approach: Approach;
  /** The judge corrects its checks after a wrong statement. New work would be measured with the old ones. */
  readonly shaky?: boolean;
}

/** Answers of a planner without anything being merged in between. */
const IDLE = 3;
const PLAN_TRIES = 3;
/** Attempts to fit one task to the rest before the planner has to think. */
const CLASHES = 3;
const RETHINK_TRIES = 2;
/** So many small remarks are worth a question of their own. */
const SMALL_NEWS = 3;
const MAX_TASKS = 100;
const MAX_NOTES = 12;
const NOTE = 300;

const BUILD = 'build/';
/** Ends the id of a leaf that runs next to another one for the same task. */
const RIVAL = '+';
const MERGE = 'merge/';
const RETHINK = 'rethink/';

export function startTree(base: string, gates: readonly ProofCommand[], without: readonly Omission[] = []): Tree {
  return {
    areas: [{ id: ROOT, asked: 0, idle: 0, news: [], state: { at: 'new' } }],
    leaves: [],
    decisions: [],
    green: base,
    holds: gates,
    passing: [],
    touched: [],
    notes: [],
    queue: [],
    riddles: [],
    solved: 0,
    amendments: [],
    ...(without.length > 0 ? { without } : {}),
  };
}

export const rootOf = (tree: Tree): AreaNode => tree.areas[0]!;

/** Something outside of the tree that has to change its plan. */
export function reopen(tree: Tree, text: string, again: boolean): Tree {
  const open = setArea(tree, ROOT, (root) => ({ ...root, idle: 0, state: { at: 'open' } }));
  // The second time, mending alone does not help.
  return again ? wonder(open, { area: ROOT, story: text, must: true }) : tell(open, ROOT, { text, urgent: true, must: true });
}

/** Something the user said, or that they want to go on. */
export function hear(tree: Tree, text: string, must: boolean): Tree {
  return setArea(tell(tree, ROOT, { text, urgent: true, ...(must ? { must } : {}) }), ROOT, (root) => ({ ...root, idle: 0 }));
}

/** Whether somebody still thinks about the plan. */
export function planning(tree: Tree): boolean {
  return tree.riddles.length > 0 || tree.areas.some(({ state, task }) => state.at === 'asking' || (state.at === 'new' && (!task || canStart(tree, task))));
}

const wonder = (tree: Tree, riddle: Omit<Riddle, 'tries'>): Tree =>
  tree.without?.includes('step-back')
    ? tell(tree, riddle.area, { text: riddle.story, urgent: true, ...(riddle.must ? { must: true } : {}) })
    : { ...tree, riddles: [...tree.riddles, { ...riddle, tries: 0 }] };

/** The strategy named for this task or area, or for the closest part around it. */
export function strategyOf(tree: Tree, id: string): string | undefined {
  const leaf = tree.leaves.find(({ task }) => task.id === id);
  const area = tree.areas.find((entry) => entry.id === id);
  const around = leaf?.area ?? area?.parent;
  return (leaf ?? area)?.task?.strategy ?? (around ? strategyOf(tree, around) : undefined);
}

const keyOf = ({ task, generation }: LeafNode): string => `${task.id}${generation === 1 ? '' : `~${String(generation)}`}`;
const isOpen = ({ state }: LeafNode): boolean => state.at === 'waiting' || state.at === 'building';

/** Everything this task has to wait for is there. */
const canStart = (tree: Tree, { after }: Task): boolean => after.every((id) => {
  const at = tree.leaves.find(({ task }) => task.id === id)?.state.at ?? tree.areas.find((area) => area.id === id)?.state.at;
  return at === undefined || at === 'merged' || at === 'dropped' || at === 'done';
});

/** Every leaf that was ever started, for whoever asks who wrote what. */
export function leavesOf(tree: Tree): readonly LeafState[] {
  return tree.leaves.flatMap(({ past, state }) => [...past, ...runners(state)]);
}

const runners = (state: NodeState): readonly LeafState[] =>
  state.at === 'building' ? [state.leaf, ...(state.rival ? [state.rival] : [])] : [];

const setLeaf = (tree: Tree, id: string, change: (node: LeafNode) => LeafNode): Tree =>
  ({ ...tree, leaves: tree.leaves.map((node) => (node.task.id === id ? change(node) : node)) });
const setArea = (tree: Tree, id: string, change: (area: AreaNode) => AreaNode): Tree =>
  ({ ...tree, areas: tree.areas.map((area) => (area.id === id ? change(area) : area)) });
const tell = (tree: Tree, id: string, news: News): Tree =>
  setArea(tree, id, (area) => ({ ...area, news: [...area.news, news], state: area.state.at === 'asking' || area.state.at === 'new' ? area.state : { at: 'open' } }));

/* ---------------------------------------------------------------- wanted -- */

export function treeActions(tree: Tree, ground: Ground, estimates: Estimates): readonly Action[] {
  const plans = tree.areas.flatMap((area): Action[] => {
    if (area.state.at !== 'asking') return [];
    const input: LookInput = { commit: tree.green, system: PLANNER, prompt: planPrompt(brief(tree, ground, area, area.state.news)) };
    return [{
      key: `plan/${area.id}-${String(area.asked + 1)}`,
      kind: 'look',
      slot: 'agent',
      priority: 2,
      input,
      model: { role: 'planner', purpose: 'build', estimate: estimates.look },
    }];
  });
  const building = tree.leaves.flatMap(({ state }) => runners(state));
  // What is almost finished goes first; new work takes the seats that are left.
  const ordered = [...building.filter(({ stage }) => stage.at !== 'work'), ...building.filter(({ stage }) => stage.at === 'work')];
  return [...mergeActions(tree, ground), ...rethinkActions(tree, ground, estimates), ...plans, ...ordered.flatMap((leaf) => leafActions(untouched(leaf) ? { ...leaf, base: tree.green } : leaf, estimates))];
}

/** Its first worker has not come back yet; until one starts, it may start from the newest state. */
const untouched = (leaf: LeafState): boolean => leaf.attempts.length === 1 && leaf.stage.at === 'work';

function mergeActions({ merge, leaves, green, holds }: Tree, { checks, judge }: Ground): readonly Action[] {
  const node = leaves.find(({ task }) => task.id === merge?.id);
  if (!merge || node?.state.at !== 'building') return [];
  const { spec } = node.state.leaf;
  if (!merge.commit) {
    const input: CombineInput = { head: green, commit: provenCommit(node.state.leaf)!, message: message(node, spec) };
    return [{ key: `${MERGE}${keyOf(node)}/combine-${String(merge.tries + 1)}`, kind: 'combine', slot: 'light', input }];
  }
  const input: CheckInput = { commit: merge.commit, commands: together(holds, spec, checks), judge };
  return [{ key: `${MERGE}${keyOf(node)}/check-${String(merge.tries + 1)}`, kind: 'check', slot: 'check', priority: 1, input }];
}

function rethinkActions({ riddles, solved, green, decisions }: Tree, { contract }: Ground, estimates: Estimates): readonly Action[] {
  const [riddle] = riddles;
  if (!riddle) return [];
  const id = `${RETHINK}${String(solved + 1)}`;
  if (riddle.insight) {
    const input: CheckInput = { commit: green, commands: riddle.insight.corrections.flatMap(({ evidence }) => evidence) };
    return [{ key: `${id}/check`, kind: 'check', slot: 'check', priority: 2, input }];
  }
  const input: LookInput = { commit: green, system: OUTSIDER, prompt: rethinkPrompt({ contract, said: statements(contract, decisions), story: riddle.story }) };
  return [{
    key: `${id}/look-${String(riddle.tries + 1)}`,
    kind: 'look',
    slot: 'agent',
    priority: 2,
    input,
    model: { role: 'outsider', purpose: 'build', estimate: estimates.look },
  }];
}

/** All checks there are. Those of the judge for parts that are not built yet show how far the product is. */
function together(holds: readonly ProofCommand[], { proof }: LeafSpec, checks: readonly JudgeCheck[]): readonly ProofCommand[] {
  const all = [...holds, ...proof.filter(({ judged }) => !judged), ...checks];
  return [...new Map(all.map((command) => [command.id, command])).values()];
}

function message({ task }: LeafNode, { criteria }: LeafSpec): string {
  const [line = ''] = task.goal.split('\n');
  const title = `${task.id}: ${line}`;
  return `${title.length <= 72 ? title : `${title.slice(0, 71)}…`}\n\n${task.goal}\n\n${criteria.map(({ id, text }) => `${id}: ${text}`).join('\n')}`;
}

function brief(tree: Tree, { contract, checks }: Ground, area: AreaNode, news: readonly News[]): Parameters<typeof planPrompt>[0] {
  const mine = [
    ...tree.leaves.filter((node) => node.area === area.id).map(({ task, state }) => ({ task, state: state.at === 'building' ? state.leaf.stage.at : state.at })),
    ...tree.areas.flatMap(({ parent, task, state }) => (parent === area.id && task ? [{ task, state: `area, ${state.at}` }] : [])),
  ];
  return {
    contract,
    criteria: contract.criteria.map((criterion) => {
      const about = checks.filter((check) => check.criterion === criterion.id);
      return { ...criterion, holds: about.length > 0 && about.every(({ id }) => tree.passing.includes(id)) };
    }),
    ...(area.task ? { area: area.task } : {}),
    standing: mine,
    decisions: tree.decisions,
    news: news.map(({ text }) => text),
  };
}

/** Everything a worker gets for this task. */
function specOf(tree: Tree, node: LeafNode, { contract, must, checks, judge, approach }: Ground): LeafSpec {
  const { task, state } = node;
  const entire = isWhole(task);
  const completes = entire ? must : must.filter(({ id }) => task.completes.includes(id));
  const own = task.criteria.map((text, index) => ({ id: `T${String(index + 1)}`, text }));
  const criteria = [...completes.map(({ id, text }) => ({ id, text })), ...own];
  const mine = checks.filter(({ criterion, keeps }) => keeps || completes.some(({ id }) => id === criterion));
  const unseen = completes.some(({ id, proof }) => proof === 'machine' && !checks.some(({ criterion }) => criterion === id));
  const carry = state.at === 'waiting' ? state.carry : undefined;
  const within = writesOf(approach, strategyOf(tree, task.id));
  return {
    id: `${BUILD}${keyOf(node)}`,
    goal: carry ? `${task.goal}\n\n${carry}` : task.goal,
    ...(task.goal.startsWith(contract.goal) ? {} : { context: contract.goal }),
    criteria: criteria.length > 0 ? criteria : [{ id: 'T1', text: 'the task above is done completely' }],
    scope: [...task.scope, ...(entire ? contract.tests : [])],
    // A planner cannot open tests the project had before; those of this run it can.
    tests: [...contract.tests, ...task.scope.filter((file) => tree.touched.includes(file))],
    ...(within.length > 0 ? { within } : {}),
    forbidden: contract.forbidden,
    interfaces: [...new Set([...contract.interfaces, ...task.interfaces])],
    decisions: [
      ...contract.decisions.map(decisionText),
      ...tree.decisions.map(({ id, text }) => `${id}: ${text}`),
      ...contract.outOfScope.map((text) => `Not part of this: ${text}`),
      ...(entire ? contract.criteria.filter(({ priority }) => priority === 'could').map(({ text }) => `Optional, only if it is cheap: ${text}`) : []),
    ],
    proof: [...tree.holds.filter(({ id }) => ownerOf(id) === undefined), ...proofOf(task), ...mine],
    judge,
    // Where no machine decides, more eyes have to.
    risk: unseen ? 'high' : task.risk,
    ...(tree.without?.includes('reviews') ? { unreviewed: true } : {}),
    ...(tree.notes.length > 0 && !tree.without?.includes('notes') ? { notes: `Earlier workers noticed (check it before you rely on it):\n${tree.notes.map((text) => `- ${text}`).join('\n')}` } : {}),
  };
}

const proofOf = ({ id, proof }: Task): readonly ProofCommand[] =>
  proof.map((command, index) => ({ id: `task/${id}/${String(index + 1)}`, timeoutMs: 600_000, ...command }));
/** The task whose proof a command is; none for the project's own checks. */
const ownerOf = (id: string): string | undefined => /^task\/(.+)\/\d+$/u.exec(id)?.[1];

/** Without a usable plan there is still one worker for everything. */
const isWhole = ({ id }: Task): boolean => /^all(?:-\d+)?$/u.test(id);

/* ---------------------------------------------------------------- events -- */

export function reduceTree(tree: Tree, event: Settled, ground: Ground): Tree {
  const { key } = event.action;
  if (key.startsWith('plan/')) return planned(tree, key, event.outcome, ground);
  if (key.startsWith(MERGE)) return merging(tree, key, event.outcome, ground);
  if (key.startsWith(RETHINK)) return rethinking(tree, key, event.outcome, ground);
  const node = tree.leaves.find(({ state }) => runners(state).some(({ spec }) => key.startsWith(`${spec.id}/`)));
  if (node?.state.at !== 'building') return tree;
  const state = race({ at: 'building', leaf: reduceLeaf(node.state.leaf, event), ...(node.state.rival ? { rival: reduceLeaf(node.state.rival, event) } : {}) });
  const lost = runners(node.state).filter(({ spec }) => !runners(state).some((leaf) => leaf.spec.id === spec.id));
  const next = setLeaf(tree, node.task.id, (entry) => ({ ...entry, state, past: [...entry.past, ...lost] }));
  return provenCommit(state.leaf) && !tree.queue.includes(node.task.id) ? { ...next, queue: [...tree.queue, node.task.id] } : next;
}

/**
 * When a repair and a fresh start have failed, two workers go on side by side, one
 * of them on another way. The first proven result counts, and the other one stops.
 */
function race({ at, leaf, rival }: Extract<NodeState, { at: 'building' }>): Extract<NodeState, { at: 'building' }> {
  if (rival) {
    if (provenCommit(leaf) || rival.stage.at === 'stuck') return { at, leaf };
    if (provenCommit(rival) || leaf.stage.at === 'stuck') return { at, leaf: rival };
    return { at, leaf, rival };
  }
  const last = leaf.attempts.at(-1)!;
  // Only at its first moment, so that there is never a third one.
  if (last.move !== 'switch' || last.commit || leaf.stage.at !== 'work' || leaf.spec.id.endsWith(RIVAL)) return { at, leaf };
  const goal = `${leaf.spec.goal}\n\nAnother worker takes the obvious way at this moment. Take one that is different at its core from everything that was tried.`;
  return { at, leaf, rival: { ...leaf, spec: { ...leaf.spec, id: `${leaf.spec.id}${RIVAL}`, goal } } };
}

function rethinking(tree: Tree, key: string, outcome: SettledOutcome, ground: Ground): Tree {
  const { contract } = ground;
  const [riddle, ...rest] = tree.riddles;
  const stage = key.slice(`${RETHINK}${String(tree.solved + 1)}/`.length);
  if (!riddle || !key.startsWith(`${RETHINK}${String(tree.solved + 1)}/`)) return tree;
  const { question: _, ...before } = tree;
  const done: Tree = { ...before, riddles: rest, solved: tree.solved + 1, ...(riddle.insight?.question ? { question: riddle.insight.question } : {}) };
  const close = (next: Tree, said: string): Tree =>
    tell(next, riddle.area, { text: `${riddle.story}${said}`, urgent: true, ...(riddle.must ? { must: true } : {}) });
  const said = statements(contract, tree.decisions);

  if (!riddle.insight) {
    if (stage !== `look-${String(riddle.tries + 1)}`) return tree;
    const insight = outcome.status === 'ok' ? parseInsight(String(outcome.value), said) : undefined;
    if (!insight) return riddle.tries + 1 < RETHINK_TRIES ? { ...tree, riddles: [{ ...riddle, tries: riddle.tries + 1 }, ...rest] } : close(done, '');
    if (insight.corrections.length > 0) return { ...tree, riddles: [{ ...riddle, insight }, ...rest] };
    return close({ ...done, ...(insight.question ? { question: insight.question } : {}) }, advise(insight));
  }

  if (stage !== 'check') return tree;
  const { insight } = riddle;
  const results = outcome.status === 'ok' ? (outcome.value as CheckReport).results : [];
  const [right, open] = [true, false].map((want) => insight.corrections.filter(({ evidence }) => (notPassed(evidence, results).length === 0) === want));
  const amendments = right!.flatMap(({ id, truth, evidence }): Amendment[] => {
    const known = said.find((statement) => statement.id === id);
    return known ? [{ contract: !tree.decisions.some(({ text }) => text === known.text), said: known.text, truth: `${truth} (corrected)`, evidence: evidence.map(({ command }) => command) }] : [];
  });
  const next: Tree = {
    ...done,
    amendments: [...done.amendments, ...amendments],
    decisions: done.decisions.map((decision) => {
      const better = amendments.find((entry) => entry.said === decision.text);
      return better ? { ...decision, text: better.truth, reason: `shown by: ${better.evidence.join('; ')}` } : decision;
    }),
  };
  return close(refreshed(next, ground), [
    ...amendments.map((entry) => `\n\nEverybody was told something that is not true: "${entry.said}". A machine has confirmed what is true: "${entry.truth}" (${entry.evidence.map((command) => `\`${command}\``).join(', ')}). It is corrected for all workers from now on. Plan the task again, and look which merged parts and proof commands rely on the old statement.`),
    ...open!.map(({ id, truth }) => `\n\nSomebody from outside doubts "${said.find((statement) => statement.id === id)?.text ?? id}" and thinks: "${truth}". The evidence did not hold, so this is only a suspicion.`),
    advise(insight),
  ].join(''));
}

const advise = ({ advice, question }: Insight): string =>
  `${advice ? `\n\nAdvice from outside: ${advice}` : ''}${question ? `\n\nOnly the user can answer this: ${question}` : ''}`;

function planned(tree: Tree, key: string, outcome: SettledOutcome, ground: Ground): Tree {
  const area = tree.areas.find(({ id, asked }) => key === `plan/${id}-${String(asked + 1)}`);
  if (area?.state.at !== 'asking') return tree;
  const { news, tries, first } = area.state;
  const change = outcome.status === 'ok' ? parsePlan(String(outcome.value), area.id, ground.contract) : undefined;
  if (!change && tries + 1 < PLAN_TRIES) {
    return setArea(tree, area.id, (entry) => ({ ...entry, asked: entry.asked + 1, state: { at: 'asking', tries: tries + 1, news, first } }));
  }
  const heard = setArea(tree, area.id, (entry) => ({
    ...entry,
    asked: entry.asked + 1,
    idle: change ? entry.idle + 1 : IDLE,
    state: { at: 'open' },
  }));
  const next = change ? replan(heard, area, change) : heard;
  // The first plan and a failed acceptance need something to be built. Without
  // a plan for it, one worker gets all of it.
  const needed = first || news.some(({ must }) => must);
  if (!needed || openIn(next, area.id)) return change ? complete(next, area, ground) : next;
  return add(next, area.id, whole(next, area, ground, news.filter(({ must }) => must)));
}

const childAreas = (tree: Tree, id: string): readonly AreaNode[] => tree.areas.filter(({ parent }) => parent === id);
const openIn = (tree: Tree, id: string): boolean =>
  tree.leaves.some((node) => node.area === id && isOpen(node)) || childAreas(tree, id).some(({ state }) => state.at !== 'done' && state.at !== 'stuck');

function whole(tree: Tree, area: AreaNode, { contract, must }: Ground, news: readonly News[]): Task {
  const base = area.task ? `${area.id}.all` : 'all';
  const count = tree.leaves.filter(({ task }) => task.id === base || task.id.startsWith(`${base}-`)).length;
  const goal = area.task?.goal ?? contract.goal;
  return {
    id: count === 0 ? base : `${base}-${String(count + 1)}`,
    kind: 'leaf',
    goal: news.length === 0 ? goal : `${goal}\n\nThis is built already. An examination of the product found the following, and your task is to put it right without breaking the rest:\n${news.map(({ text }) => text).join('\n\n')}`,
    criteria: area.task?.criteria ?? [],
    completes: area.task?.completes ?? must.map(({ id }) => id),
    scope: area.task?.scope ?? ['**'],
    interfaces: area.task?.interfaces ?? [],
    after: [],
    proof: area.task?.proof ?? [],
    risk: area.task?.risk ?? 'normal',
  };
}

function replan(tree: Tree, area: AreaNode, change: PlanChange): Tree {
  const dropped = change.drop.reduce((state, { id, reason }) => drop(state, area.id, id, reason), tree);
  const settled: Tree = {
    ...dropped,
    holds: dropped.holds.filter(({ id }) => {
      const owner = ownerOf(id);
      return !owner || !change.retire.includes(owner) || dropped.leaves.find(({ task }) => task.id === owner)?.area !== area.id;
    }),
    decisions: [
      ...dropped.decisions.filter(({ id, area: owner }) => owner !== area.id || !change.decisions.some((entry) => entry.id === id)),
      ...change.decisions.filter(({ id }) => !dropped.decisions.some((entry) => entry.id === id && entry.area !== area.id)),
    ],
  };
  return change.tasks.reduce((state, task) => add(state, area.id, task), settled);
}

function drop(tree: Tree, area: string, id: string, reason: string): Tree {
  const node = tree.leaves.find(({ task }) => task.id === id);
  if (node?.area === area && node.state.at !== 'merged') {
    const { queue, merge, ...rest } = setLeaf(tree, id, (entry) => ({
      ...entry,
      state: { at: 'dropped', reason },
      past: [...entry.past, ...runners(entry.state)],
    }));
    return { ...rest, queue: queue.filter((entry) => entry !== id), ...(merge && merge.id !== id ? { merge } : {}) };
  }
  const inner = tree.areas.find((entry) => entry.id === id && entry.parent === area);
  if (!inner || inner.state.at === 'done') return tree;
  const mine = [...tree.leaves.filter((entry) => entry.area === id).map(({ task }) => task.id), ...childAreas(tree, id).map((entry) => entry.id)];
  const empty = mine.reduce((state, child) => drop(state, id, child, reason), tree);
  return setArea(empty, id, (entry) => ({ ...entry, news: [], state: { at: 'done' } }));
}

/** Work under way and merged work is not replaced by naming it again; planners repeat themselves. */
function add(tree: Tree, area: string, task: Task): Tree {
  const known = tree.leaves.find((node) => node.task.id === task.id);
  if (known) {
    if (known.area !== area) return tree;
    if (known.state.at === 'building' || known.state.at === 'merged') {
      return setLeaf(tree, task.id, (node) => ({ ...node, task: { ...node.task, completes: [...new Set([...node.task.completes, ...task.completes])] } }));
    }
    // A task that never started keeps what is known about it.
    if (known.state.at === 'waiting') return setLeaf(tree, task.id, (node) => ({ ...node, task: { ...task, kind: 'leaf' } }));
    return setLeaf(tree, task.id, (node) => ({ ...node, task: { ...task, kind: 'leaf' }, generation: node.generation + 1, clashes: 0, state: { at: 'waiting' } }));
  }
  const inner = tree.areas.find(({ id }) => id === task.id);
  if (inner) {
    if (inner.parent !== area || inner.state.at !== 'stuck') return tree;
    return setArea(drop(tree, area, task.id, 'planned again'), task.id, (entry) => ({ ...entry, task, idle: 0, state: { at: 'new' } }));
  }
  if (tree.leaves.length + tree.areas.length >= MAX_TASKS) return tree;
  if (task.kind === 'area') {
    return { ...tree, areas: [...tree.areas, { id: task.id, parent: area, task, asked: 0, idle: 0, news: [], state: { at: 'new' } }] };
  }
  return { ...tree, leaves: [...tree.leaves, { task, area, generation: 1, clashes: 0, state: { at: 'waiting' }, past: [] }] };
}

/** A criterion that no task completes would only be missed at the very end. */
function complete(tree: Tree, area: AreaNode, { must }: Ground): Tree {
  if (area.id !== ROOT) return tree;
  const covered = new Set([
    ...tree.leaves.filter(({ state }) => state.at !== 'dropped').flatMap(({ task }) => (isWhole(task) ? must.map(({ id }) => id) : task.completes)),
    ...tree.areas.flatMap(({ task }) => task?.completes ?? []),
  ]);
  const missing = must.filter(({ id, proof }) => proof !== 'human' && !covered.has(id));
  if (missing.length === 0) return tree;
  return tell(tree, ROOT, { urgent: true, text: `No task has these under "completes": ${missing.map(({ id }) => id).join(', ')}. Add what is missing, or list the task that completes them again.` });
}

function merging(tree: Tree, key: string, outcome: SettledOutcome, ground: Ground): Tree {
  const { merge, ...rest } = tree;
  const node = tree.leaves.find(({ task }) => task.id === merge?.id);
  if (!merge || node?.state.at !== 'building') return tree;
  const stage = key.slice(`${MERGE}${keyOf(node)}/`.length);
  const { leaf } = node.state;
  if (stage !== `${merge.commit ? 'check' : 'combine'}-${String(merge.tries + 1)}`) return tree;
  if (outcome.status !== 'ok') {
    const error = outcome.status === 'failed' ? outcome.error : 'cancelled';
    return merge.tries === 0 ? { ...tree, merge: { ...merge, tries: 1 } } : clash(rest, node, leaf, `It could not be put together with the rest: ${error}`);
  }
  if (!merge.commit) {
    const result = outcome.value as CombineResult;
    if (result.status === 'conflict') return clash(rest, node, leaf, `Others changed the same places in ${result.files.join(', ')}.`);
    return { ...tree, merge: { ...merge, commit: result.commit, files: result.files, tries: 0 } };
  }
  const { results } = outcome.value as CheckReport;
  const all = together(tree.holds, leaf.spec, ground.checks);
  // Checks for parts that nobody has built yet may be red.
  const bound = all.filter(({ id, judged }) => !judged || tree.passing.includes(id) || leaf.spec.proof.some((proof) => proof.id === id));
  const red = notPassed(bound, results);
  if (red.length > 0) {
    const owners = [...new Set(red.flatMap(({ id }) => ownerOf(id) ?? []))].filter((id) => id !== node.task.id);
    const { text } = checkFailure({ brief: { ...leaf.spec, criteria: ground.must }, proof: all }, red);
    return clash(rest, node, leaf, `Together with the rest, these fail${owners.length > 0 ? ` (proof of ${owners.join(', ')})` : ''}:\n${text}`);
  }
  return merged(rest, node, leaf, merge.commit, merge.files, ground.checks.filter(({ id }) => results.some((result) => result.id === id && result.ok)).map(({ id }) => id));
}

function merged(tree: Tree, node: LeafNode, leaf: LeafState, commit: string, files: readonly string[], passing: readonly string[]): Tree {
  const { task, area } = node;
  const handoff = leaf.attempts.at(-1)?.handoff;
  const next: Tree = {
    ...setLeaf(tree, task.id, (entry) => ({ ...entry, past: [...entry.past, leaf], state: { at: 'merged', commit } })),
    green: commit,
    holds: [...tree.holds, ...proofOf(task)],
    passing,
    touched: [...new Set([...tree.touched, ...files])],
    notes: [...new Set([...tree.notes, ...(handoff?.surprises ?? []).map((text) => text.slice(0, NOTE))])].slice(-MAX_NOTES),
    queue: tree.queue.filter((id) => id !== task.id),
  };
  const rested = above(next, area).reduce((state, id) => setArea(state, id, (entry) => ({ ...entry, idle: 0 })), next);
  const said = (title: string, items: readonly string[] = []): string => (items.length > 0 ? `\n${title}:\n${items.map((item) => `- ${item}`).join('\n')}` : '');
  const text = said('Left the task here', handoff?.deviations) + said('Has to be done elsewhere', handoff?.followUps) + said('May still be wrong', handoff?.concerns);
  return text === '' ? rested : tell(rested, area, { text: `${task.id} is merged. Its worker says:${text}`, urgent: (handoff?.deviations.length ?? 0) > 0 });
}

/** The area and everything it is a part of. */
function above(tree: Tree, id: string): readonly string[] {
  const parent = tree.areas.find((area) => area.id === id)?.parent;
  return parent ? [id, ...above(tree, parent)] : [id];
}

/** It was right on its own and does not fit any more: the same task again, from where the others are now. */
function clash(tree: Tree, node: LeafNode, leaf: LeafState, why: string): Tree {
  const { task } = node;
  const clashes = node.clashes + 1;
  const free = { ...tree, queue: tree.queue.filter((id) => id !== task.id) };
  const past = [...node.past, leaf];
  if (clashes >= CLASHES) return stuck(setLeaf(free, task.id, (entry) => ({ ...entry, past, clashes })), node, why);
  const carry = `This was built and proven already, but the project moved on in the meantime. \`git diff ${leaf.base} ${provenCommit(leaf)!}\` shows that work. Carry over what still fits; do not start from nothing. ${why}`;
  return setLeaf(free, task.id, (entry) => ({ ...entry, past, clashes, generation: entry.generation + 1, state: { at: 'waiting', carry } }));
}

function stuck(tree: Tree, { task, area }: LeafNode, reason: string, tried: readonly string[] = []): Tree {
  const story = [`${task.id} is stuck. ${reason}`, `Its task was: ${task.goal}`, ...tried].join('\n\n');
  return wonder(setLeaf(tree, task.id, (entry) => ({ ...entry, state: { at: 'stuck', reason } })), { area, story });
}

/* ----------------------------------------------------------------- steps -- */

/** A leaf that says a check of the judge is wrong. */
export function disputed(tree: Tree): { readonly id: string; readonly wrong: readonly WrongCheck[]; readonly judge: string } | undefined {
  for (const { task, state } of tree.leaves) {
    for (const { stage, spec } of runners(state)) {
      if (stage.at === 'waiting') return { id: task.id, wrong: stage.wrong, judge: spec.judge ?? '' };
    }
  }
  return undefined;
}

/** The judge has corrected its checks: that leaf goes on with them. */
export function resumed(tree: Tree, id: string, ground: Ground): Tree {
  return setLeaf(tree, id, (node) => {
    if (node.state.at !== 'building') return node;
    const { proof } = specOf(tree, node, ground);
    const { leaf, rival } = node.state;
    return { ...node, state: { at: 'building', leaf: resumeLeaf(leaf, ground.judge, proof), ...(rival ? { rival: resumeLeaf(rival, ground.judge, proof) } : {}) } };
  });
}

/** Whoever is still at work is measured by what is known now, not by what was known when it started. */
export function refreshed(tree: Tree, ground: Ground): Tree {
  return {
    ...tree,
    leaves: tree.leaves.map((node) => {
      if (node.state.at !== 'building') return node;
      const { proof, judge, interfaces, decisions } = specOf(tree, node, ground);
      const renew = (leaf: LeafState): LeafState =>
        leaf.stage.at === 'work' ? { ...leaf, spec: { ...leaf.spec, proof, interfaces, decisions, ...(judge ? { judge } : {}) } } : leaf;
      const { leaf, rival } = node.state;
      return { ...node, state: { at: 'building', leaf: renew(leaf), ...(rival ? { rival: renew(rival) } : {}) } };
    }),
  };
}

/** Everything that follows without an action. Ends when nothing changes any more. */
export function growTree(tree: Tree, ground: Ground): Tree {
  for (let state = tree; ; ) {
    const next = step(state, ground);
    if (next === state) return state;
    state = next;
  }
}

function step(tree: Tree, ground: Ground): Tree {
  const lost = tree.leaves.find(({ state }) => state.at === 'building' && state.leaf.stage.at === 'stuck');
  if (lost?.state.at === 'building' && lost.state.leaf.stage.at === 'stuck') {
    const { leaf } = lost.state;
    const tried = [...lost.past.filter(({ spec }) => spec.id.replace(RIVAL, '') === leaf.spec.id.replace(RIVAL, '')), leaf].flatMap(({ attempts }) => attempts).map(({ n, move, failure }) => `Attempt ${String(n)} (${move}):\n${(failure?.text ?? 'no failure was written down').slice(0, 800)}`);
    return stuck(setLeaf(tree, lost.task.id, (entry) => ({ ...entry, past: [...entry.past, leaf] })), lost, lost.state.leaf.stage.reason, tried);
  }
  const [first] = tree.queue;
  if (!tree.merge && first) return { ...tree, merge: { id: first, files: [], tries: 0 } };

  const building = tree.leaves.filter(({ state }) => state.at === 'building');
  const ready = !ground.shaky && tree.leaves.find(({ task, state }) =>
    state.at === 'waiting' && canStart(tree, task) &&
    !building.some((other) => overlap(task.scope, other.task.scope)));
  if (ready) return setLeaf(tree, ready.task.id, (node) => ({ ...node, state: { at: 'building', leaf: startLeaf(specOf(tree, node, ground), tree.green) } }));

  for (const area of tree.areas) {
    const next = areaStep(tree, area);
    if (next) return next;
  }
  return tree;
}

function areaStep(tree: Tree, area: AreaNode): Tree | undefined {
  const { id, task, news, idle } = area;
  const ask = (about: readonly News[], first = false): Tree =>
    setArea(tree, id, (entry) => ({ ...entry, news: [], state: { at: 'asking', tries: 0, news: about, first } }));
  // Its planner starts when the work before it is there to be looked at.
  if (area.state.at === 'new') return !task || canStart(tree, task) ? ask(news, true) : undefined;
  if (area.state.at !== 'open') return undefined;

  const open = tree.leaves.filter((node) => node.area === id && (isOpen(node) || node.state.at === 'stuck'));
  const inner = childAreas(tree, id).filter(({ state }) => state.at !== 'done');
  const finished = open.length === 0 && inner.length === 0;
  if (tree.riddles.some((riddle) => riddle.area === id && riddle.must)) return undefined;
  const listens = news.length > 0 && idle < IDLE;
  if (listens && (finished || news.some(({ urgent }) => urgent) || news.length >= SMALL_NEWS)) return ask(news);
  if (finished) return setArea(tree, id, (entry) => ({ ...entry, news: [], state: { at: 'done' } }));
  if (moves(tree, id) || tree.riddles.some((riddle) => above(tree, riddle.area).includes(id))) return undefined;

  const waits = [...open.map((node) => `${node.task.id} [${node.state.at}] after ${node.task.after.join(', ') || 'nothing'}`), ...inner.map((other) => `area ${other.id} [${other.state.at}]`)];
  if (idle < IDLE) return ask([...news, { urgent: true, text: `Nothing can go on here any more:\n${waits.join('\n')}` }]);
  const why = [...open.map((node) => ({ id: node.task.id, state: node.state })), ...inner]
    .flatMap((node) => (node.state.at === 'stuck' ? [`${node.id}: ${node.state.reason}`] : []));
  const reason = (why.join('\n') || `these tasks wait for each other: ${waits.join('; ')}`) + (tree.question && !area.parent ? `\n\nOnly you can answer this: ${tree.question}` : '');
  const given = setArea(tree, id, (entry) => ({ ...entry, state: { at: 'stuck', reason } }));
  return area.parent ? tell(given, area.parent, { urgent: true, text: `The area ${id} is stuck. ${reason}` }) : given;
}

/** Whether something here goes on by itself. A task that only waits for its files does. */
function moves(tree: Tree, id: string): boolean {
  return tree.leaves.some(({ area, task, state }) => area === id && (state.at === 'building' || (state.at === 'waiting' && canStart(tree, task)))) ||
    childAreas(tree, id).some((area) => area.state.at === 'asking' || (area.state.at === 'new' && canStart(tree, area.task!)) || moves(tree, area.id));
}
