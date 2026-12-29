/** What finished runs have cost on this machine, to say beforehand what the next one may cost. */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { EngineState } from '../engine/index.js';
import { agreed, required, standing, type RunState } from '../policy/index.js';
import { ultraHome } from './run-dir.js';

export interface PastRun {
  readonly runId: string;
  readonly status: string;
  readonly strategy: string;
  /** The models that built, as <provider>/<model> separated by commas. */
  readonly worker?: string;
  /** Criteria that decide about success, and how many of them were proven. */
  readonly criteria: number;
  readonly proven: number;
  readonly usd: number;
  readonly tokens: number;
  readonly ms: number;
}

const fileIn = (home: string): string => path.join(home, 'history.jsonl');

export function remember(state: RunState, engine: EngineState, home = ultraHome()): void {
  const contract = agreed(state);
  if (!contract || !engine.finished) return;
  const past: PastRun = {
    runId: state.runId,
    status: engine.finished.status,
    strategy: state.input.approach?.main ?? 'build',
    worker: state.input.worker?.map(({ endpoint, model }) => `${endpoint}/${model}`).join(','),
    criteria: required(contract).length,
    proven: standing(state).filter(({ state: how, criterion }) => (how === 'checked' || how === 'reviewed') && criterion.priority !== 'could').length,
    usd: engine.spent.usd,
    tokens: engine.spent.tokens,
    ms: engine.finished.at - engine.createdAt,
  };
  mkdirSync(home, { recursive: true });
  appendFileSync(fileIn(home), `${JSON.stringify(past)}\n`);
}

export function pastRuns(home = ultraHome()): readonly PastRun[] {
  let text = '';
  try {
    text = readFileSync(fileIn(home), 'utf8');
  } catch {
    return [];
  }
  const runs = text.split('\n').flatMap((line): PastRun[] => {
    try {
      const run = JSON.parse(line) as PastRun;
      return [run.criteria, run.proven, run.usd, run.tokens, run.ms].every(Number.isFinite) ? [run] : [];
    } catch {
      return [];
    }
  });
  // A run that went on after its end is there twice. The later entry includes the earlier one.
  return [...new Map(runs.map((run) => [run.runId, run])).values()];
}

export interface Range {
  readonly from: number;
  readonly to: number;
}

export interface Forecast {
  /** So many runs it is based on. */
  readonly runs: number;
  readonly usd: Range;
  readonly tokens: Range;
  readonly ms: Range;
}

/** Fewer say nothing. */
const ENOUGH = 3;

/** From cost per proven criterion. A range, because a single number would be a promise nobody can keep. */
export function forecast(past: readonly PastRun[], next: { readonly criteria: number; readonly strategy: string }): Forecast | undefined {
  const useful = past.filter(({ proven }) => proven > 0);
  const same = useful.filter(({ strategy }) => strategy === next.strategy);
  const base = (same.length >= ENOUGH ? same : useful).slice(-30);
  if (base.length < ENOUGH) return undefined;
  const range = (value: (run: PastRun) => number): Range => {
    const sorted = base.map((run) => value(run) / run.proven).sort((a, b) => a - b);
    const at = (share: number): number => sorted[Math.round((sorted.length - 1) * share)]! * next.criteria;
    return { from: at(0.1), to: at(0.9) };
  };
  return { runs: base.length, usd: range(({ usd }) => usd), tokens: range(({ tokens }) => tokens), ms: range(({ ms }) => ms) };
}
