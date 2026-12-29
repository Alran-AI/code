/** What the user gets at the end: the result, the proof, and everything that is still open. */

import { type EngineState, type Usage } from '../engine/index.js';
import { duration } from './board.js';
import { agreed, candidate, standing, type RunState } from './state.js';
import { leavesOf } from './tree.js';

const flat = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim();
const short = (text: string, length: number): string => (flat(text).length <= length ? flat(text) : `${flat(text).slice(0, length - 1)}…`);
const list = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join('\n');
const section = (title: string, body: string): string => (body === '' ? '' : `## ${title}\n\n${body}`);
const unique = (lines: readonly string[]): readonly string[] => [...new Set(lines.map(flat))];

const HOW = {
  checked: 'proven by a machine',
  reviewed: 'seen by an independent reviewer, no machine check exists',
  yours: 'only you can judge this',
  open: '**not proven**',
} as const;

/** Markdown. Everything in it comes from the log; no model writes about its own work here. */
export function report(state: RunState, engine: EngineState): string {
  const { runId, input, tree, before, changes, delivered } = state;
  const contract = agreed(state);
  const { finished } = engine;
  const all = standing(state);
  const open = all.filter(({ state: how, criterion }) => how === 'open' && criterion.priority !== 'could');
  const extra = all.filter(({ state: how, criterion }) => how === 'open' && criterion.priority === 'could');
  const yours = all.filter(({ state: how }) => how === 'yours');
  const leaves = tree ? leavesOf(tree) : [];
  const merged = (tree?.leaves ?? []).filter(({ state: at }) => at.at === 'merged');
  const handoffs = merged.flatMap(({ task, past }) => {
    const handoff = past.at(-1)?.attempts.at(-1)?.handoff;
    return handoff ? [{ task, handoff }] : [];
  });
  const remarks = unique([...leaves.flatMap((leaf) => leaf.remarks), ...(state.acceptance?.remarks ?? [])]);
  const branch = delivered?.commit && !delivered.error ? delivered.branch : undefined;

  return `${[
    `# Ultra: ${contract?.title ?? runId}`,
    finished
      ? `**${finished.status}**: ${flat(finished.reason)}. ${all.length > 0 ? `${String(all.length - open.length - extra.length - yours.length)} of ${String(all.length - extra.length - yours.length)} criteria are proven.` : ''}`
      : 'This run is still under way. This is its state now.',
    section('In two minutes', list([
      ...(branch ? [
        `The result is on the branch \`${branch}\`. Your own branch was not touched.`,
        `Look at it: \`git diff ${input.base.slice(0, 12)} ${branch}\``,
        `Take it over: \`git merge ${branch}\``,
        `Repeat the proof on a clean copy, without any model: \`alran ultra verify ${runId}\``,
      ] : ['There is no result to look at.']),
      ...(contract?.interfaces ?? []).slice(0, 5).map((line) => `How to reach it: ${line}`),
      ...yours.map(({ criterion }) => `Please look yourself: ${criterion.text}`),
      ...open.map(({ criterion }) => `Not proven: ${criterion.text}`),
    ])),
    section('The request, word for word', `> ${[input.goal, ...state.words.map((text) => `Later: ${text}`)].join('\n').split('\n').join('\n> ')}`),
    section('What had to be true', all.map(({ criterion, state: how, evidence }) =>
      `- **${criterion.id}**${criterion.priority === 'must' ? '' : ` (${criterion.priority})`}: ${flat(criterion.text)}\n  - ${HOW[how]}${how === 'open' ? '' : unique(evidence).slice(0, 3).map((line) => `\n  - ${short(line, 300)}`).join('')}`).join('\n')),
    section('What you changed on the way', list(changes)),
    section('Decisions', list([
      ...(contract?.decisions ?? []).map((text) => flat(text)),
      ...(tree?.decisions ?? []).map(({ text, reason }) => `${flat(text)} Reason: ${short(reason, 200)}`),
    ])),
    section('Assumptions that turned out to be wrong', list((tree?.amendments ?? []).map(({ said, truth, evidence }) => `"${flat(said)}" became "${flat(truth)}", shown by \`${evidence.join('; ')}\``))),
    section('Open points', list([
      ...open.map(({ criterion }) => `${criterion.id} is not proven: ${flat(criterion.text)}`),
      ...extra.map(({ criterion }) => `Optional, not examined: ${flat(criterion.text)}`),
      ...(tree?.leaves ?? []).flatMap(({ task, state: at }) => (at.at === 'stuck' ? [`Nobody could solve "${short(task.goal, 100)}": ${short(at.reason, 300)}`] : [])),
      ...(tree?.question ? [`Only you can answer this: ${flat(tree.question)}`] : []),
      ...unique(handoffs.flatMap(({ handoff }) => [...handoff.deviations, ...handoff.concerns])).map((text) => `A worker says: ${short(text, 300)}`),
      ...remarks.map((text) => `A reviewer says: ${short(text, 300)}`),
      ...(before?.red ?? []).map((id) => `Red before this run already, and not looked at: \`${id}\``),
    ])),
    section('How it was built', list(merged.map(({ task, past }) => {
      const attempts = past.reduce((sum, leaf) => sum + leaf.attempts.length, 0);
      return `${short(task.goal, 160)} (${attempts === 1 ? 'first attempt' : `${String(attempts)} attempts`})`;
    }))),
    section('Lessons you could keep', unique(handoffs.flatMap(({ task, handoff }) => handoff.surprises.map((text) => `${short(text, 300)} (from ${task.id})`))).length === 0 ? '' :
      `Workers noticed this about the project. Nothing of it was written into your files; copy what is right into the instructions of the project.\n\n${list(unique(handoffs.flatMap(({ task, handoff }) => handoff.surprises.map((text) => `${short(text, 300)} (from ${task.id})`))))}`),
    section('What it cost', costs(state, engine, all.filter(({ state: how }) => how === 'checked' || how === 'reviewed').length)),
  ].filter((part) => part !== '').join('\n\n')}\n`;
}

const amount = ({ usd, tokens, requests }: Usage): string => `$${usd.toFixed(2)} | ${tokens.toLocaleString('en-US')} | ${requests.toLocaleString('en-US')}`;

function costs(state: RunState, { spent, spentByRole, limits, createdAt, finished, models }: EngineState, proven: number): string {
  const usedBy = (role: string): string =>
    [...new Set(models.filter((choice) => choice.role === role).map(({ endpoint, model }) => `${endpoint}/${model}`))].join(', ');
  const rows = [...spentByRole].sort(([, a], [, b]) => b.tokens - a.tokens).map(([role, usage]) => `| ${role} | ${amount(usage)} | ${usedBy(role) || 'none seen'} |`);
  return [
    `| Role | Money | Tokens | Requests | Model |\n|---|---|---|---|---|\n${rows.join('\n')}\n| **all** | ${amount(spent)} | |`,
    [
      limits.usd === null ? '' : `The limit was $${String(limits.usd)}.`,
      proven > 0 ? `That is $${(spent.usd / proven).toFixed(3)} and ${Math.round(spent.tokens / proven).toLocaleString('en-US')} tokens for each proven criterion.` : '',
      finished ? `It took ${duration(finished.at - createdAt)}.` : '',
      candidate(state) ? '' : 'Nothing could be merged.',
    ].filter((part) => part !== '').join(' '),
  ].join('\n\n');
}
