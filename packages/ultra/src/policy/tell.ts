/** What happened, in lines a person can read. Works without color and in 80 columns. */

import { NO_USAGE, addUsage, type EngineEvent } from '../engine/index.js';
import { agreed, standing, type RunState } from './state.js';
import { leavesOf } from './tree.js';

const STEPS: readonly (readonly [RegExp, (match: RegExpExecArray) => string])[] = [
  [/^await\//u, () => 'waiting for what you named; this costs nothing'],
  [/^before\//u, () => 'running the checks of the project as it is now'],
  [/^contract\/write-\d+$/u, () => 'writing down what has to be true at the end'],
  [/^steer\/\d+-1$/u, () => 'working out what your words change'],
  [/^ask\/\d+$/u, () => 'answering your question'],
  [/^contract\/critic-\d+$/u, () => 'another model compares that with your request'],
  [/^judge\/v1\/write-1$/u, () => 'writing checks, before anything is built'],
  [/^judge\/v(\d+)\/write-1$/u, () => 'correcting the checks'],
  [/^judge\/v\d+\/trial$/u, () => 'running the checks without the product: they have to fail now'],
  [/^judge\/v\d+\/critic-1$/u, () => 'another model looks for mistakes in the checks'],
  [/^plan\/root-1$/u, () => 'dividing the work into parts'],
  [/^plan\/(.+)-(\d+)$/u, ([, area, n]) => `${area === 'root' ? 'changing the plan' : `${area!}: planning this part`}${n === '1' ? '' : `, question ${n!}`}`],
  [/^build\/([^/~+]+)(?:~(\d+))?(\+)?\/(\d+)\/work$/u, ([, id, start, rival, n]) => `${id!}: building${rival ? ' on another way at the same time' : ''}, attempt ${n!}${start ? ` after start ${start}` : ''}`],
  [/^rethink\/\d+\/look-1$/u, () => 'stepping back: which assumption is wrong?'],
  [/^rethink\/\d+\/check$/u, () => 'checking the evidence that an assumption is wrong'],
  [/^build\/([^/~+]+)[^/]*\/[\d.]+\/check-1$/u, ([, id]) => `${id!}: checking the result in a clean copy`],
  [/^build\/([^/~+]+)[^/]*\/[\d.]+\/review-(\w+)-1$/u, ([, id, angle]) => `${id!}: reviewing ${ANGLES[angle!] ?? angle!}`],
  [/^accept\/\d+\/review-(\w+)-1$/u, ([, angle]) => `reviewing: ${ANGLES[angle!] ?? angle!}`],
  [/^merge\/([^/~+]+)[^/]*\/check-1$/u, ([, id]) => `${id!}: checking it together with everything else`],
  [/\/reproduce(?:-again)?$/u, () => 'repeating the reported defects'],
  [/\/refute-1$/u, () => 'another model tries to refute the reported defects'],
  [/\/dispute-1$/u, () => 'the same check fails again: is the check wrong?'],
  [/^accept\/\d+\/check-1$/u, () => 'examining the finished product'],
  [/^deliver\//u, () => 'handing over the result'],
];

const ANGLES: Readonly<Record<string, string>> = {
  diff: 'the change',
  behaviour: 'using the product like a user',
  request: 'is everything there that was asked for?',
};

/** What a step is about. Repeated steps have no words of their own, unless `any` asks for them. */
export function describe(key: string, any = false): string | undefined {
  for (const [pattern, say] of STEPS) {
    const match = pattern.exec(any ? key.replace(/-\d+$/u, '-1') : key) ?? pattern.exec(key);
    if (match) return say(match);
  }
  return undefined;
}

/** Steps that exist to judge somebody else's work, so they claim independence in their words. */
export function isJudgingStep(key: string): boolean {
  return /\/(?:critic|review-\w+|refute|dispute)(?:-\d+)?$/u.test(key);
}

/**
 * The words for a step that could not get a model other than the author's.
 * A review of one's own work is not a review, and says so instead of
 * claiming another model (issue #153).
 */
export function selfReviewLabel(key: string, said: string): string {
  if (!isJudgingStep(key)) return said;
  return said.startsWith('another model')
    ? `self-review, not independent: the same model${said.slice('another model'.length)}`
    : `${said} (self-review, not independent)`;
}

const time = (at: number): string => new Date(at).toTimeString().slice(0, 5);
const first = (text: string, length: number): string => {
  const line = text.replaceAll(/\s+/gu, ' ').trim();
  return line.length <= length ? line : `${line.slice(0, length - 1)}…`;
};

/** One event as lines. Most events say nothing: they matter to the machine only. */
export function tell(event: EngineEvent): readonly string[] {
  const at = time(event.at);
  switch (event.type) {
    case 'effect.intent': {
      const said = event.run > 1 ? undefined : describe(event.action.key);
      if (!said) return [];
      const words = event.model?.selfReview === true ? selfReviewLabel(event.action.key, said) : said;
      return [`${at}  ${words}${event.model ? `  (${first(event.model.model, 30)})` : ''}`];
    }
    case 'effect.result': {
      const { outcome } = event;
      if (outcome.status === 'throttled' || outcome.status === 'outage') return [`${at}  the model provider is busy or down; going on by itself later`];
      if (outcome.status === 'failed') return [`${at}  failed: ${first(outcome.error, 60)}`];
      return [];
    }
    case 'rest.started':
      return [`${at}  waiting for: ${event.wakes.map(({ why }) => why).join(', ') || 'a message'}`];
    default:
      return [];
  }
}

/** The contract as soon as it is agreed on. */
export function tellContract(state: RunState): readonly string[] {
  const contract = agreed(state);
  if (!contract) return [];
  return [
    '', 'What has to be true at the end:',
    ...contract.criteria.map(({ id, text, priority }) => `  ${id} ${priority === 'must' ? '' : `(${priority}) `}${text}`),
    ...contract.decisions.map((text) => `  Decided: ${text}`), '',
  ];
}

/** The plan, in the order it can be built. */
export function tellPlan({ tree }: RunState): readonly string[] {
  if (!tree) return [];
  const parts = [
    ...tree.leaves.filter(({ state }) => state.at !== 'dropped').map(({ task }) => task),
    ...tree.areas.flatMap(({ task }) => (task ? [task] : [])),
  ];
  return [
    `The plan has ${String(parts.length)} ${parts.length === 1 ? 'part' : 'parts'}:`,
    ...parts.map(({ id, goal, after, kind }) => `  ${id}${kind === 'area' ? ' (planned in detail later)' : ''}: ${first(goal, 160)}${after.length > 0 ? `  [after ${after.join(', ')}]` : ''}`),
    ...tree.decisions.map(({ text, reason }) => `  Decided: ${first(text, 200)} (${first(reason, 120)})`), '',
  ];
}

const STANDING = { checked: 'proven by a check', reviewed: 'seen by a reviewer', yours: 'please look yourself', open: 'NOT proven' } as const;

/** The end of a run: what is proven, what is not, where it is and what it cost. */
export function tellEnd(state: RunState, events: readonly EngineEvent[]): readonly string[] {
  const last = events.at(-1);
  if (last?.type !== 'run.finished') return [];
  const spent = events.reduce((sum, event) => (event.type === 'effect.result' || event.type === 'effect.lost' ? addUsage(sum, event.usage) : sum), NO_USAGE);
  const remarks = [...new Set([...(state.tree ? leavesOf(state.tree) : []).flatMap((leaf) => leaf.remarks), ...(state.acceptance?.remarks ?? [])])];
  const { delivered, before } = state;
  if (state.input.planOnly && !state.go && !delivered) return ['', ...tellPlan(state), `Nothing has been built yet. Let it build with: alran ultra resume ${state.runId}`];
  const amendments = state.tree?.amendments ?? [];
  return [
    '', `${last.status.toUpperCase()}: ${last.reason}`, '',
    ...standing(state).map(({ criterion, state: how }) => `  ${criterion.id} ${STANDING[how]}: ${criterion.text}`),
    ...(amendments.length > 0 ? ['', 'Assumptions that turned out to be wrong:', ...amendments.map(({ said, truth }) => `  ${first(said, 200)}\n  -> ${first(truth, 200)}`)] : []),
    ...(before?.red.length ? ['', 'Already red before this run, and not looked at:', ...before.red.map((id) => `  ${id}`)] : []),
    ...(remarks.length > 0 ? ['', 'Remarks of the reviewers:', ...remarks.map((text) => `  ${first(text, 300)}`)] : []),
    '',
    delivered && !delivered.error ? `Result: branch ${delivered.branch} (git diff HEAD...${delivered.branch})` : 'There is no result to look at.',
    `Used: ${spent.usd.toFixed(2)} USD, ${String(Math.round(spent.tokens / 1_000))}k tokens, ${String(Math.round((last.at - events[0]!.at) / 60_000))} minutes`,
  ];
}
