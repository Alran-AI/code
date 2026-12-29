/**
 * The state of a run at a glance: what is proven, what happens now, what comes
 * next, and whether the user has to do anything. Pure, from the log alone.
 */

import type { EngineState } from '../engine/index.js';
import { agreed, standing, type RunState } from './state.js';
import { describe, isJudgingStep, selfReviewLabel } from './tell.js';
import type { LeafNode } from './tree.js';

export interface Board {
  readonly runId: string;
  readonly title: string;
  readonly status: 'running' | 'waiting' | 'paused' | 'left' | 'succeeded' | 'partial' | 'blocked' | 'stopped';
  /** Criteria that decide about success, without those only the user can judge. */
  readonly proven: number;
  readonly total: number;
  readonly usd: number;
  readonly limitUsd: number | null;
  readonly elapsedMs: number;
  /** Worker models in endpoint/model form, ordered by first use. */
  readonly models: readonly string[];
  readonly now: readonly string[];
  readonly proof: readonly string[];
  readonly next: readonly string[];
  readonly you: readonly string[];
}

const flat = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim();
/** The first sentence, which is what a task is called when people talk about it. */
const name = (text: string): string => /^.*?[.!?:](?=\s|$)/u.exec(flat(text))?.[0].replace(/[.:]$/u, '') ?? flat(text);
const count = (n: number, one: string, many = `${one}s`): string => `${String(n)} ${n === 1 ? one : many}`;
const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

export function board(state: RunState, engine: EngineState, input: { readonly now: number; readonly alive: boolean }): Board {
  const contract = agreed(state);
  const all = standing(state);
  const counted = all.filter(({ criterion, state: how }) => criterion.priority !== 'could' && how !== 'yours');
  const { finished, control, resting } = engine;
  const status = finished?.status ?? (!input.alive ? 'left' : control === 'paused' ? 'paused' : resting ? 'waiting' : 'running');
  return {
    runId: state.runId,
    title: contract?.title ?? ('contract' in state.contract ? state.contract.contract.title : name(state.input.goal)),
    status,
    proven: counted.filter(({ state: how }) => how === 'checked' || how === 'reviewed').length,
    total: counted.length,
    usd: engine.spent.usd,
    limitUsd: engine.limits.usd,
    elapsedMs: (finished?.at ?? input.now) - engine.createdAt,
    models: engine.models.filter(({ role }) => role === 'worker').map(({ endpoint, model }) => `${endpoint}/${model}`),
    now: nowLines(state, engine, status),
    proof: proofLines(state),
    next: finished ? [] : nextLines(state),
    you: youLines(state, status, all.filter(({ state: how }) => how === 'yours').map(({ criterion }) => criterion.text)),
  };
}

function nowLines(state: RunState, engine: EngineState, status: Board['status']): readonly string[] {
  if (engine.finished) return [`Over: ${flat(engine.finished.reason)}`];
  if (status === 'left') return ['Nobody works on it: its background process is gone'];
  if (status === 'paused') return ['Paused'];
  if (status === 'waiting') {
    return [`Waiting without any cost: ${(engine.resting?.wakes ?? []).map((wake) => `${wake.why}${'at' in wake ? `, next try at ${clock(wake.at)}` : ''}`).join('; ') || 'for a message'}`];
  }
  const leaves = state.tree?.leaves ?? [];
  const running = [...engine.effects.values()].filter((effect) => effect.status === 'running');
  const lines = leaves.flatMap((node) => {
    const mine = running.filter((effect) => new RegExp(`^(?:build|merge)/${node.task.id.replaceAll('.', '\\.')}(?:~\\d+)?\\+?/`, 'u').test(effect.action.key));
    if (mine.length === 0) return [];
    const keys = mine.map(({ action }) => action.key);
    // A review by the task's own author is not a review, and the board says so.
    const selfReview = mine.some(({ action, model }) => model?.selfReview === true && isJudgingStep(action.key));
    return [`${name(node.task.goal)} · ${phase(node, keys, selfReview)}`];
  });
  const others = running
    .filter(({ action }) => !/^(?:build|merge)\//u.test(action.key))
    .flatMap(({ action, model }) => {
      const said = describe(action.key, true);
      return said ? [model?.selfReview === true ? selfReviewLabel(action.key, said) : said] : [];
    });
  return [...new Set([...lines, ...others])].map((line) => line.charAt(0).toUpperCase() + line.slice(1));
}

function phase({ state }: LeafNode, keys: readonly string[], selfReview: boolean): string {
  if (keys.some((key) => key.startsWith('merge/'))) return 'being put together with the rest';
  if (!keys.some((key) => key.endsWith('/work'))) return selfReview ? 'being checked (self-review, not independent)' : 'being checked';
  const attempts = state.at === 'building' ? state.leaf.attempts : [];
  if (attempts.length < 2) return 'being built';
  const failure = attempts.findLast((attempt) => attempt.failure)?.failure?.text;
  const way = state.at === 'building' && state.rival ? 'two ways at the same time' : `${ORDINAL[attempts.length - 1] ?? `${String(attempts.length)}th`} attempt`;
  return `${way}${failure ? ` after: ${name(failure)}` : ''}`;
}

function proofLines({ bench, tree, judge }: RunState): readonly string[] {
  const checks = bench?.checks ?? [];
  if (!tree || checks.length === 0) return [judge.at === 'ready' ? 'No machine check is possible; reviewers decide' : 'The checks are being written, before anything is built'];
  const passing = checks.filter(({ id }) => tree.passing.includes(id)).length;
  const merged = tree.leaves.filter(({ state }) => state.at === 'merged').length;
  return [`${String(passing)} of ${count(checks.length, 'check')} ${checks.length === 1 ? 'passes' : 'pass'}, with ${count(merged, 'part')} put together`];
}

function nextLines(state: RunState): readonly string[] {
  if (!agreed(state)) return ['Checks for every criterion, then the plan'];
  if (!state.tree) return ['The plan, then building'];
  if (state.acceptance) return ['Handing over the result'];
  const waiting = state.tree.leaves.filter(({ state: at }) => at.at === 'waiting').map(({ task }) => name(task.goal));
  const said = state.steers.map(({ text }) => `What you said: ${name(text)}`);
  return [...said, ...waiting, 'The full check of the finished product'];
}

function youLines(state: RunState, status: Board['status'], yours: readonly string[]): readonly string[] {
  const id = state.runId;
  if (state.contract.at === 'ready' && state.contract.contract.questions.length > 0 && status !== 'stopped') {
    return [`Answer ${count(state.contract.contract.questions.length, 'question')}: alran ultra watch ${id}`];
  }
  const look = yours.map((text) => `Only you can judge: ${flat(text)}`);
  const { delivered } = state;
  const result = delivered?.commit && !delivered.error ? [`Look at the branch ${delivered.branch}, then merge it if you like it`] : [];
  switch (status) {
    case 'succeeded': return [...result, ...look];
    case 'partial':
    case 'blocked': return [...(state.tree?.question ? [`Answer this: ${flat(state.tree.question)}`] : []), `Say how to go on: alran ultra steer "..." ${id}`, ...result];
    case 'stopped': return [state.input.planOnly && !state.go ? `Let it build: alran ultra resume ${id}` : `Nothing needed. To go on: alran ultra resume ${id}`, ...result];
    case 'paused':
    case 'left': return [`Go on with: alran ultra resume ${id}`];
    default: return ['Nothing needed'];
  }
}

const clock = (at: number): string => new Date(at).toTimeString().slice(0, 5);

export function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const [days, hours] = [Math.floor(minutes / 1_440), Math.floor((minutes % 1_440) / 60)];
  if (days > 0) return `${String(days)}d ${String(hours)}h`;
  return hours > 0 ? `${String(hours)}h ${String(minutes % 60)}m` : `${String(minutes)}m`;
}

/* ---------------------------------------------------------------- drawing -- */

const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}]/u;
const NONE = /[\p{Mn}\p{Me}\p{Cf}]/u;
const cells = (char: string): number => (NONE.test(char) ? 0 : WIDE.test(char) ? 2 : 1);
const widthOf = (text: string): number => [...text].reduce((sum, char) => sum + cells(char), 0);

/** Output of models and commands may move the cursor or change colors. Here it is only text. */
// eslint-disable-next-line no-control-regex
const harmless = (text: string): string => flat(text.replaceAll(/\u001B\[[0-9;?]*[ -/]*[@-~]/gu, '').replaceAll(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/gu, ''));

function fit(text: string, width: number): string {
  const clean = harmless(text);
  if (widthOf(clean) <= width) return clean;
  let [out, used] = ['', 0];
  for (const char of clean) {
    if (used + cells(char) > width - 1) break;
    out += char;
    used += cells(char);
  }
  return `${out.trimEnd()}…`;
}

/** Lines of the same kind that are shown; the rest is counted. */
const SHOWN = 4;
const LABEL = 7;

const money = ({ usd, limitUsd }: Board): string => `$${usd.toFixed(2)}${limitUsd === null ? '' : ` of $${String(limitUsd)}`}`;
const proven = ({ proven: done, total }: Board): string => (total === 0 ? 'nothing proven yet' : `${String(done)} of ${String(total)} proven`);

/** At most `width` columns, no color, no line longer than the screen. */
export function drawBoard(view: Board, width = 80): readonly string[] {
  const right = [proven(view), money(view), duration(view.elapsedMs)].join('    ');
  const left = width - LABEL - widthOf(right) - 2;
  const title = fit(view.title, Math.max(left, 10));
  const head = left >= 10
    ? [`Ultra  ${title}${' '.repeat(width - LABEL - widthOf(title) - widthOf(right))}${right}`]
    : [fit(`Ultra  ${view.title}`, width), fit(`       ${right.replaceAll('    ', '  ')}`, width)];
  const rows = ([['Now', view.now], ['Proof', view.proof], ['Models', view.models], ['Next', view.next], ['You', view.you]] as const).flatMap(([label, lines]) => {
    // What the user has to do is never cut off.
    const whole = label === 'You';
    const shown = whole || lines.length <= SHOWN ? lines : [...lines.slice(0, SHOWN - 1), `and ${String(lines.length - SHOWN + 1)} more`];
    return shown.flatMap((line) => (whole ? wrap(harmless(line), width - LABEL) : [fit(line, width - LABEL)])).map((line, index) => `${(index === 0 ? label : '').padEnd(LABEL)}${line}`);
  });
  return [...head, ...rows];
}

function wrap(text: string, width: number): readonly string[] {
  const lines: string[] = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && widthOf(last) + 1 + widthOf(word) <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** The same as sentences, for screen readers and for logs: no columns, no cut words, no signs. */
export function readBoard(view: Board): readonly string[] {
  const part = (label: string, lines: readonly string[]): readonly string[] => (lines.length === 0 ? [] : [`${label}: ${lines.map((line) => harmless(line).replaceAll(' · ', ', ')).join('. ')}.`]);
  return [
    `Ultra run ${harmless(view.title)}, ${view.status === 'left' ? 'left alone' : view.status}. ${view.total === 0 ? 'Nothing is proven yet' : `${String(view.proven)} of ${String(view.total)} criteria are proven`}. ${view.usd.toFixed(2)} dollars used${view.limitUsd === null ? '' : ` of ${String(view.limitUsd)}`}. Time: ${duration(view.elapsedMs)}.`,
    ...part('Now', view.now),
    ...part('Proof', view.proof),
    ...part('Models', view.models),
    ...part('Next', view.next),
    ...part('For you to do', view.you),
  ];
}
