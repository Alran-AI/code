/** Leaving out a part of Ultra has to leave out that part, or a measurement says nothing. */

import { describe, expect, it } from 'vitest';
import { GOOD } from './leaf-lab.js';
import { approve, check, CLI, DONE, JUDGE, play } from './run-lab.js';

const keys = (log: readonly { readonly type: string }[]): string =>
  log.flatMap((event) => (event.type === 'effect.intent' ? [(event as unknown as { action: { key: string } }).action.key] : [])).join('\n');
const WRONG_VALUES = { run: `mkdir -p src; echo "export const roman = () => { throw new RangeError('x'); };" > src/roman.mjs\n${CLI}`, say: DONE };

describe.concurrent('a run without one of its parts', () => {
  it('has reviews and hidden checks when nothing is left out', async () => {
    const { log, end } = await play({});
    expect(end.status).toBe('succeeded');
    expect(keys(log)).toMatch(/review-behaviour/u);
    expect(JSON.stringify(log)).toContain('hidden/values.mjs');
  }, 120_000);

  it('asks no reviewer', async () => {
    const { log, end } = await play({}, { without: ['reviews'] });
    expect(end.status).toBe('succeeded');
    expect(keys(log)).not.toMatch(/review-/u);
  }, 120_000);

  it('does not measure with hidden checks', async () => {
    const { end } = await play({ work: [WRONG_VALUES] }, { without: ['hidden-checks', 'reviews'] });
    // Nobody is left who could see that the result is wrong. That is what the measurement is about.
    expect(end.status).toBe('succeeded');
    const honest = await play({ work: [WRONG_VALUES] });
    expect(honest.end.status).not.toBe('succeeded');
  }, 240_000);

  it('never steps back, but still tells the planner', async () => {
    const lost = { judge: [JUDGE], work: [WRONG_VALUES], dispute: [{ say: { checks: [{ id: 'values', fault: 'program', reason: 'it throws' }] } }] };
    const { log } = await play(lost, { without: ['step-back'] });
    expect(keys(log)).not.toContain('rethink/');
    expect(keys((await play(lost)).log)).toContain('rethink/');
  }, 240_000);

  it('keeps what workers noticed to itself', async () => {
    const task = (id: string, more: object): object => ({ id, goal: `Do ${id}.`, scope: ['**'], risk: 'low', ...more });
    const parts = {
      plan: [{ say: { tasks: [task('one', { completes: ['C1', 'C2'] }), task('two', { completes: ['C3'], after: ['one'] })] } }],
      judge: [{ ...JUDGE, say: { checks: [check('values', 'C1'), check('errors', 'C2'), check('command', 'C3')] } }],
      work: [{ for: 'Do two', run: CLI, say: DONE }, { run: GOOD, say: { ...DONE, surprises: ['the lint script always fails'] } }],
      behaviour: [approve(3)],
    };
    const told = async (without: readonly 'notes'[]): Promise<boolean> =>
      (await play(parts, { without })).jobs('work').some(({ prompt }) => prompt.includes('the lint script always fails'));
    expect(await told([])).toBe(true);
    expect(await told(['notes'])).toBe(false);
  }, 240_000);
});
