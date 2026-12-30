import { describe, expect, it } from 'vitest';
import { parseChange, standing, type Contract } from '../../src/policy/index.js';
import { git } from '../node/helpers.js';
import { GOOD, type Part, type Play } from './leaf-lab.js';
import { approve, check, CLI, COMMAND, contractOf, DONE, ERRORS, ERRORS_CHECK, JUDGE, play, VALUES, VALUES_CHECK } from './run-lab.js';

const goal = 'Write roman(n) in src/roman.mjs for 1 to 3999. Everything else throws a RangeError.';
const WISH = 'I also want a command: node cli.mjs 14 prints XIV';
const files = (project: string, branch = 'ultra/r1'): string[] => git(project, 'diff', '--name-only', 'main', branch).split('\n');

/** First only the function is asked for; the command comes later. */
const LATER: Play = {
  contract: [{ say: contractOf([VALUES, ERRORS]) }],
  judge: [{ run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } }, JUDGE],
  clerk: [{ say: { add: [COMMAND], change: [], drop: [], interfaces: { add: ['node cli.mjs <n>'] }, summary: 'a command is added' } }],
  work: [{ run: GOOD, say: DONE }, { run: CLI, say: DONE }],
};

describe.concurrent('what the user says on the way', () => {
  it('becomes a criterion with a check of its own while the work goes on', async () => {
    const { end, run, project, jobs } = await play(LATER, { goal }, [{ id: 'm1', kind: 'steer', body: WISH, during: 'build/all/1/work' }]);
    expect(end).toEqual({ status: 'succeeded', reason: 'all 3 criteria hold' });
    expect(files(project)).toEqual(['cli.mjs', 'src/roman.mjs']);
    expect(standing(run).map(({ criterion, state }) => [criterion.id, state])).toEqual([['C1', 'checked'], ['C2', 'checked'], ['C3', 'checked']]);
    expect(run.changes).toEqual([`C3 is new: ${COMMAND.text}`]);
    expect(jobs('judge')[1]!.prompt).toContain(`C3 is new: ${COMMAND.text}`);
    // The acceptance reads the words themselves, not what a model made of them.
    expect(jobs('request').at(-1)!.prompt).toContain(WISH);
  }, 120_000);

  it('opens a finished run again, moves its branch forward, and leaves a branch in use alone', async () => {
    const steer = { id: 'm1', kind: 'steer', body: WISH } as const;
    const { end, project } = await play(LATER, { goal }, [], 50, undefined, [steer]);
    expect(end.status).toBe('succeeded');
    expect(files(project)).toEqual(['cli.mjs', 'src/roman.mjs']);
    const used = await play(LATER, { goal }, [], 50, undefined, [(where) => git(where, 'checkout', '-q', 'ultra/r1'), steer]);
    expect(used.run.delivered?.branch).toBe('ultra/r1-2');
    expect(files(used.project)).toEqual(['src/roman.mjs']);
    expect(git(used.project, 'status', '--porcelain')).toBe('');
  }, 120_000);

  it('reaches everybody even when no model can say what it changes', async () => {
    const { run, jobs } = await play({ ...LATER, clerk: [{ say: 'no idea' }] }, { goal }, [], 50, undefined, [{ id: 'm1', kind: 'steer', body: WISH }]);
    expect(run.changes).toEqual([`noted: ${WISH}`]);
    expect(jobs('clerk')).toHaveLength(3);
    expect(jobs('request').at(-1)!.prompt).toContain(WISH);
  }, 120_000);

  it('answers a question about a finished run and changes nothing', async () => {
    const { end, run, jobs, log } = await play({ narrator: [{ say: 'All of it is proven.' }] }, {}, [], 50, undefined, [{ id: 'm1', kind: 'ask', body: { question: 'Is it done?', story: '10:00 building' } }]);
    expect(end.status).toBe('succeeded');
    expect(run.asks[0]!.answer).toBe('All of it is proven.');
    expect(jobs('narrator')[0]!.prompt).toMatch(/C3 \[proven\][\s\S]*10:00 building[\s\S]*Is it done\?/u);
    expect(jobs('work')).toHaveLength(1);
    expect(log.filter(({ type }) => type === 'run.finished')).toHaveLength(2);
  }, 120_000);

  it('plans only, and builds that plan once somebody says so', async () => {
    const { end, run, jobs, log } = await play({}, { planOnly: true }, [], 50, undefined, [{ id: 'm1', kind: 'resume' }]);
    expect(log.find(({ type }) => type === 'run.finished')).toMatchObject({ status: 'stopped', reason: expect.stringMatching(/plan is ready/u) });
    const built = log.findIndex((event) => event.type === 'effect.intent' && event.action.kind === 'work');
    expect(built).toBeGreaterThan(log.findIndex(({ type }) => type === 'run.finished'));
    expect(end.status).toBe('succeeded');
    expect(run.tree!.leaves).toHaveLength(1);
    expect(jobs('judge')).toHaveLength(1);
  }, 120_000);

  it('hands over what is proven when it is stopped, and finishes the rest after a resume', async () => {
    const plan: Part = { say: { tasks: [
      { id: 'core', goal: 'the function', completes: ['C1', 'C2'], scope: ['src/**'] },
      { id: 'cli', goal: 'the command', completes: ['C3'], scope: ['cli.mjs'], after: ['core'] },
    ] } };
    const { end, project, log } = await play({ plan: [plan], work: [{ run: GOOD, say: DONE, for: 'the function' }, { run: `sleep 1\n${CLI}`, say: DONE, for: 'the command' }], diff: [approve(3)] }, {}, [{ id: 'm1', kind: 'stop', during: 'build/cli/1/work' }], 50, undefined, [
      (where) => expect(files(where)).toEqual(['src/roman.mjs']),
      { id: 'm2', kind: 'resume' },
    ]);
    expect(log.find(({ type }) => type === 'run.finished')).toMatchObject({ status: 'stopped' });
    expect(end.status).toBe('succeeded');
    expect(files(project)).toEqual(['cli.mjs', 'src/roman.mjs']);
  }, 120_000);
});

describe('a change of the contract', () => {
  const contract: Contract = {
    title: 't', goal: 'g', interfaces: ['a <n>'], forbidden: [], tests: [], outOfScope: [], questions: [], decisions: [],
    criteria: [{ id: 'C1', text: 'a prints the number', priority: 'must', proof: 'machine' }, { id: 'C2', text: 'a is quick enough', priority: 'should', proof: 'review' }],
  };
  const read = (answer: object, from = contract) => parseChange(JSON.stringify(answer), from);

  it('never gives an id twice, and drops only what is there', () => {
    const first = read({ add: [], change: [], drop: ['C2', 'C9'] })!;
    expect(first.contract.criteria.map(({ id }) => id)).toEqual(['C1']);
    const second = read({ add: [{ text: 'a prints it twice' }], change: [], drop: [] }, first.contract)!;
    expect(second.contract.criteria.map(({ id }) => id)).toEqual(['C1', 'C3']);
  });

  it('does not let a contract become empty, and says nothing when nothing changes', () => {
    expect(read({ add: [], change: [], drop: ['C1'] })).toBeUndefined();
    expect(read({ add: [], change: [{ id: 'C1', text: 'a prints the number' }], drop: [] })!.different).toEqual([]);
  });
});

describe('a steer that changes the contract', () => {
  const withQuestions: Contract = {
    title: 't',
    goal: 'g',
    interfaces: ['a <n>'],
    forbidden: [],
    tests: [],
    outOfScope: [],
    questions: [{ id: 'Q1', question: 'is it quick enough?', options: ['yes', 'no'], preset: 'no' }],
    decisions: [],
    criteria: [{ id: 'C1', text: 'a prints the number', priority: 'must', proof: 'machine' }],
  };

  const CONTRACT_PLAY: Play = {
    contract: [{ say: { ...contractOf([VALUES]), questions: withQuestions.questions } }],
    judge: [{ run: VALUES_CHECK, say: { checks: [check('values', 'C1')] } }],
    clerk: [{ say: { add: [], change: [{ id: 'C1', text: 'a prints MCMXCIV for 1994' }], drop: [], interfaces: { add: [], drop: [] }, summary: 'criterion changed' } }],
    work: [{ run: GOOD, say: DONE }],
  };

  it('drops default decisions when the steer changes the contract', async () => {
    const steer = { id: 'm1', kind: 'steer', body: WISH } as const;
    const { run } = await play(CONTRACT_PLAY, { goal, ask: false }, [], 50, undefined, [steer]);
    const decisions = (run as { contract?: { contract?: { decisions?: readonly string[] } } }).contract!.contract!.decisions!;
    expect(decisions.some((text) => text.includes('no (default)'))).toBe(false);
    expect(decisions.some((text) => text.includes('The user said later'))).toBe(true);
  }, 120_000);
});
