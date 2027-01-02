/**
 * The stall cap: a leaf that turns no machine sub-check green for four attempts
 * in a row is stuck, wherever the ladder would have gone next.
 *
 * Driven through `reduceLeaf` with synthesized settled events: one attempt is a
 * work report followed by the judge's check answers.
 */

import { describe, expect, it } from 'vitest';
import type { SettledOutcome } from '../../src/engine/index.js';
import {
  reduceLeaf,
  startLeaf,
  type CheckResult,
  type LeafSpec,
  type LeafState,
  type Settled,
  type WorkReport,
} from '../../src/policy/index.js';

const SPEC: LeafSpec = {
  id: 'roman',
  goal: 'Write roman(n) in src/roman.mjs.',
  criteria: [{ id: 'C1', text: 'roman(n) returns the numeral for every n.' }],
  scope: ['src/**'],
  forbidden: [],
  interfaces: [],
  decisions: [],
  proof: [
    { id: 'one', command: 'node one.mjs' },
    { id: 'two', command: 'node two.mjs' },
  ],
  risk: 'low',
};

const BASE = 'b0';
const USAGE = { usd: 0, tokens: 0, requests: 0 };

let clock = 0;
const settled = (key: string, kind: string, outcome: SettledOutcome): Settled => ({
  type: 'settled',
  at: ++clock,
  action: { key, kind, input: {} },
  outcome,
  usage: USAGE,
});

const report = (commit: string, more: Partial<WorkReport> = {}): WorkReport => ({
  commit,
  base: BASE,
  files: ['src/roman.mjs'],
  end: 'done',
  handoff: { done: [], evidence: [], deviations: [], surprises: [], concerns: [], followUps: [] },
  violations: [],
  hints: [],
  ...more,
});

const results = (entries: readonly [string, boolean, string][]): CheckResult[] =>
  entries.map(([id, ok, reason]) => ({ id, ok, reason, excerpt: '' }));

/** Both checks red, for a reason that tells the failures apart. */
const red = (reason: string): CheckResult[] => results([['one', false, reason], ['two', false, `${reason} too`]]);

/** One full attempt: the worker commits, then the judge's checks answer. */
const attempt = (leaf: LeafState, commit: string, check: readonly CheckResult[]): LeafState => {
  const n = leaf.attempts.at(-1)!.n;
  const worked = reduceLeaf(leaf, settled(`${SPEC.id}/${String(n)}/work`, 'work', { status: 'ok', value: report(commit) }));
  return reduceLeaf(worked, settled(`${SPEC.id}/${String(n)}/check-1`, 'check', { status: 'ok', value: { results: check } }));
};

const reasonOf = (leaf: LeafState): string => (leaf.stage.at === 'stuck' ? leaf.stage.reason : '');

describe('the stall cap', () => {
  it('is stuck after four attempts that turned no check green', () => {
    let leaf = startLeaf(SPEC, BASE);
    // Every failure is a different one, so the ladder alone would have gone on:
    // fresh start, then more repairs, then a switch to another model.
    for (const word of ['alpha', 'beta', 'gamma', 'delta']) leaf = attempt(leaf, 'c', red(word));
    expect(leaf.attempts.map(({ move }) => move)).toEqual(['first', 'repair', 'repair', 'fresh']);
    expect(leaf.stalls).toBe(4);
    expect(leaf.stage.at).toBe('stuck');
    expect(reasonOf(leaf)).toMatch(/no machine sub-check went green in 4 attempts in a row/ui);
  });

  it('counts a green check as progress and lets the ladder run on', () => {
    let leaf = startLeaf(SPEC, BASE);
    leaf = attempt(leaf, 'c1', red('alpha'));
    expect(leaf.stalls).toBe(1);
    leaf = attempt(leaf, 'c2', results([['one', true, 'fine'], ['two', false, 'beta']]));
    expect(leaf.stalls).toBe(0);
    expect(leaf.stage.at).toBe('work');
    leaf = attempt(leaf, 'c3', red('gamma'));
    expect(leaf.stalls).toBe(1);
    leaf = attempt(leaf, 'c4', red('delta'));
    // Four attempts in, but one of them made progress: not stuck, and a fifth
    // attempt is already queued. Without the reset this leaf would be stuck here.
    expect(leaf.stalls).toBe(2);
    expect(leaf.stage.at).toBe('work');
    expect(leaf.attempts.map(({ move }) => move)).toEqual(['first', 'repair', 'repair', 'fresh', 'repair']);
  });

  it('ends a repeated failure after the same four attempts, now with a diagnosis', () => {
    let leaf = startLeaf(SPEC, BASE);
    for (let i = 0; i < 4; i++) leaf = attempt(leaf, 'c', red('same'));
    expect(leaf.attempts.map(({ move }) => move)).toEqual(['first', 'repair', 'fresh', 'switch']);
    expect(leaf.stage.at).toBe('stuck');
    expect(reasonOf(leaf)).toMatch(/no machine sub-check went green in 4 attempts in a row/ui);
  });

  it('counts a worker that broke off or broke a rule as no progress', () => {
    let leaf = startLeaf(SPEC, BASE);
    leaf = reduceLeaf(leaf, settled(`${SPEC.id}/1/work`, 'work', { status: 'failed', error: 'the process died' }));
    expect(leaf.stalls).toBe(1);
    expect(leaf.stage.at).toBe('work');
    leaf = reduceLeaf(leaf, settled(`${SPEC.id}/2/work`, 'work', { status: 'failed', error: 'the process died again' }));
    expect(leaf.stalls).toBe(2);

    const other = startLeaf(SPEC, BASE);
    const breaking = reduceLeaf(
      other,
      settled(`${SPEC.id}/1/work`, 'work', {
        status: 'ok',
        value: report('c', { violations: [{ rule: 'scope', file: 'src/x.mjs', detail: 'outside the scope' }] }),
      }),
    );
    expect(breaking.stalls).toBe(1);
    expect(breaking.stage.at).toBe('work');
  });
});