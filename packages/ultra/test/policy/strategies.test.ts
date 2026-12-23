import { describe, expect, it } from 'vitest';
import { forecast, type PastRun } from '../../src/node/index.js';
import { parseStrategy, STRATEGIES, strategyOf } from '../../src/policy/index.js';
import { git } from '../node/helpers.js';
import { GOOD, type Part } from './leaf-lab.js';
import { approve, CLI, DONE, play } from './run-lab.js';

const known = STRATEGIES;

describe.concurrent('strategies', () => {
  it('tell every role what this kind of work needs, and a part can be of another kind', async () => {
    const plan: Part = { say: { tasks: [
      { id: 'core', goal: 'the function', completes: ['C1', 'C2'], scope: ['src/**'] },
      { id: 'cli', goal: 'the command', completes: ['C3'], scope: ['cli.mjs'], strategy: 'optimize' },
    ] } };
    const { end, run, jobs } = await play(
      { plan: [plan], work: [{ run: GOOD, say: DONE, for: 'the function' }, { run: CLI, say: DONE, for: 'the command' }] },
      { approach: { main: 'migrate', known } },
    );
    expect(end.status).toBe('succeeded');
    const { contract, checks, work } = known.find(({ name }) => name === 'migrate')!;
    expect(jobs('contract')[0]!.system).toContain(contract);
    expect(jobs('judge')[0]!.system).toContain(checks);
    expect(jobs('plan')[0]!.system).toContain('- audit: something is examined');
    const system = (goal: string): string => jobs('work').find(({ prompt }) => prompt.includes(`${goal}\n`))!.system!;
    expect(system('the function')).toContain(work);
    expect(system('the command')).toContain('A change without a measurable gain is taken back');
    expect(system('the command')).not.toContain(work);
    expect(strategyOf(run.tree!, 'cli')).toBe('optimize');
  }, 120_000);

  it('keep files out of reach, whatever a planner allows', async () => {
    // The part calls itself something else; the limit of the run still holds.
    const plan: Part = { say: { tasks: [{ id: 'core', goal: 'the function', completes: ['C1', 'C2', 'C3'], scope: ['**'], strategy: 'build' }] } };
    const { end, jobs, project } = await play({ plan: [plan], work: [{ run: `${GOOD}\n${CLI}`, say: DONE }] }, { approach: { main: 'audit', known } });
    expect(end.status).toBe('blocked');
    expect(jobs('work')[0]!.prompt).toMatch(/only files that match one of\n- audit\/\*\*/u);
    expect(jobs('work')[1]!.prompt).toContain('work of this kind does not change such files');
    expect(git(project, 'branch', '--list', 'ultra/*').trim()).toBe('');
  }, 120_000);

  it('start when the command of the user succeeds, from what the project is then', async () => {
    const { end, run, log, project } = await play({ diff: [approve(3)] }, { when: 'test ! -e never' });
    expect(end.status).toBe('succeeded');
    expect(run.input.base).toBe(git(project, 'rev-parse', 'HEAD').trim());
    const intents = log.flatMap((event) => (event.type === 'effect.intent' ? [event.action.key] : []));
    expect(intents[0]).toBe('await/1');
    expect(log.findIndex((event) => event.type === 'effect.result')).toBeLessThan(log.findIndex((event) => event.type === 'effect.intent' && event.action.key !== 'await/1'));
  }, 120_000);

  it('are refused when something in the file has no meaning', () => {
    const file = (head: string, body = ''): (() => unknown) => () => parseStrategy(`---\n${head}\n---\n${body}`, 'mine.md');
    expect(file('name: docs\ndescription: only words\nwrites: ["docs/**", "*.md"]', '## Work\nWrite short.\n')()).toEqual({ name: 'docs', description: 'only words', writes: ['docs/**', '*.md'], work: 'Write short.' });
    expect(file('name: docs\ndescription: d\nwrite: docs/**')).toThrow('mine.md: the head knows only');
    expect(file('name: docs\ndescription: d\nwrites: []')).toThrow('names no files');
    expect(file('name: Docs x\ndescription: d')).toThrow('lower-case');
    expect(file('name: docs\ndescription: d', '## Works\nx')).toThrow('no section "Works"');
    expect(() => parseStrategy('just text', 'mine.md')).toThrow('head');
    expect(new Set(STRATEGIES.map(({ name }) => name))).toEqual(new Set(['build', 'migrate', 'hunt', 'refactor', 'test', 'audit', 'optimize', 'watch']));
  });
});

describe('a forecast', () => {
  const run = (n: number, strategy = 'build'): PastRun => ({ runId: String(n), status: 'succeeded', strategy, criteria: 10, proven: 10, usd: n, tokens: n * 1_000, ms: n * 60_000 });
  it('is a range from runs of the same kind, and nothing without experience', () => {
    expect(forecast([run(1), run(2)], { criteria: 5, strategy: 'build' })).toBeUndefined();
    const past = [run(1), run(2), run(3), run(100, 'hunt'), { ...run(50), proven: 0 }];
    expect(forecast(past, { criteria: 5, strategy: 'build' })).toMatchObject({ runs: 3, usd: { from: 0.5, to: 1.5 } });
    expect(forecast(past, { criteria: 5, strategy: 'audit' })).toMatchObject({ runs: 4, usd: { from: 0.5, to: 50 } });
  });
});
