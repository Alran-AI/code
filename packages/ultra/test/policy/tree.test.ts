import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '../../src/engine/index.js';
import { overlap, parsePlan, standing, type Contract } from '../../src/policy/index.js';
import { git } from '../node/helpers.js';
import type { Part, Play } from './leaf-lab.js';
import { approve, check, contractOf, criterion, play, write } from './run-lab.js';

const PARTS = ['add', 'sub', 'mul', 'neg'] as const;
const SIGN = { add: 'a + b', sub: 'a - b', mul: 'a * b', neg: '-a' };
const GOAL = 'A calculator: node calc.mjs add|sub|mul|neg <a> [b] prints the result.';

const CORE = `mkdir -p ops && cat > calc.mjs <<'X'
const [, , name, ...numbers] = process.argv;
const { run } = await import(\`./ops/\${name}.mjs\`);
console.log(run(...numbers.map(Number)));
X
echo "export const run = () => 0;" > ops/zero.mjs`;
const build = (name: keyof typeof SIGN): string => `sleep 0.6; echo "export const run = (a, b) => ${SIGN[name]};" > ops/${name}.mjs`;

const task = (id: string, more: object = {}) => ({
  id, goal: `Build ${id} of the calculator.`, criteria: [`${id} is there`], scope: [`ops/${id}.mjs`], after: ['core'], risk: 'low', ...more,
});
const CORE_TASK = task('core', { scope: ['calc.mjs', 'ops/zero.mjs'], after: [], proof: [{ command: 'node calc.mjs zero', expect: '^0' }] });
const PLAN = { tasks: [CORE_TASK, ...PARTS.map((name, index) => task(name, { completes: [`C${String(index + 1)}`] }))] };

const CALLS = { add: ['add 2 3', '5'], sub: ['sub 7 3', '4'], mul: ['mul 6 7', '42'], neg: ['neg 9', '-9'] };
const JUDGE: Part = {
  run: PARTS.map((name) => write(name, `import { execSync } from 'node:child_process';\nif (execSync('node calc.mjs ${CALLS[name][0]!}').toString().trim() !== '${CALLS[name][1]!}') process.exit(1);`)).join('\n'),
  say: { checks: PARTS.map((name, index) => check(name, `C${String(index + 1)}`)) },
};
const DONE = { done: ['built it'] };
const work = (id: string, run: string, say: object = DONE): Part => ({ for: `Build ${id} of the calculator.`, run, say });
const WORK = [work('core', CORE), ...PARTS.map((name) => work(name, build(name)))];
const CALC: Play = {
  contract: [{ say: contractOf(PARTS.map((name) => criterion(`node calc.mjs ${name} works`)), { title: 'calc', interfaces: ['node calc.mjs <name> <numbers>'] }) }],
  judge: [JUDGE],
  plan: [{ say: PLAN }],
  work: WORK,
  behaviour: [approve(4)],
  request: [approve(4)],
};
const FILES = { 'README.md': 'calc\n' };
const run = (change: Play, usd = 50) => play({ ...CALC, ...change }, { goal: GOAL, gates: [] }, [], usd, FILES);

/** The most workers that were busy at the same moment. */
function together(log: readonly EngineEvent[]): number {
  const busy = new Set<string>();
  let most = 0;
  for (const event of log) {
    if (event.type === 'effect.intent' && event.action.kind === 'work') busy.add(event.action.key);
    if (event.type === 'effect.result') busy.delete(event.key);
    most = Math.max(most, busy.size);
  }
  return most;
}

describe.concurrent('the living tree', () => {
  it('builds the parts at the same time and proves them together', async () => {
    const { end, run: state, log, project, jobs } = await run({});
    expect(end).toEqual({ status: 'succeeded', reason: 'all 4 criteria hold' });
    expect(together(log)).toBe(4);
    expect(jobs('plan')).toHaveLength(1);
    expect(git(project, 'log', '--format=%s', 'main..ultra/r1').split('\n').sort()).toEqual(
      ['add', 'core', 'mul', 'neg', 'sub'].map((id) => `${id}: Build ${id} of the calculator.`));
    expect(standing(state).map(({ state: how }) => how)).toEqual(['checked', 'checked', 'checked', 'checked']);
    // A worker knows what its part belongs to, and not what the hidden checks are.
    const job = jobs('work').find(({ prompt }) => prompt.includes('Build mul'))!;
    expect(job.prompt).toContain(GOAL);
    expect(job.prompt).not.toMatch(/ultra-judge\/hidden|6 7/u);
  }, 120_000);

  it('cuts again when a task is stuck, and goes on with the rest meanwhile', async () => {
    const wrong = work('mul', 'echo "export const run = (a, b) => a + b;" > ops/mul.mjs');
    const better = task('mul', { goal: 'Build mul of the calculator. SECOND CUT.', completes: ['C3'] });
    const { end, jobs, run: state } = await run({
      plan: [{ say: PLAN }, { say: { tasks: [better] } }],
      work: [{ for: 'SECOND CUT', run: build('mul'), say: DONE }, wrong, ...WORK.filter(({ for: about }) => !about!.includes('mul'))],
    });
    expect(end.status).toBe('succeeded');
    expect(jobs('plan')).toHaveLength(2);
    const { prompt } = jobs('plan')[1]!;
    expect(prompt).toMatch(/mul is stuck\.[\s\S]*Attempt 1 \(first\)[\s\S]*It is about: C3/u);
    expect(prompt).not.toMatch(/6 7|hidden\/mul/u);
    expect(state.tree!.leaves.map(({ task: { id }, generation }) => `${id} ${String(generation)}`)).toContain('mul 2');
  }, 120_000);

  it('does not let a part in that breaks another one, and has it fitted again', async () => {
    // `sub` is right on its own, but it throws away what `add` needs from the shared entry.
    const entry = (rest: string): string => `sleep 1; perl -pi -e 's|^console.log.*|${rest}|' calc.mjs`;
    const breaks = work('sub', `${build('sub')}; ${entry('if (name === "add") process.exit(3); console.log(run(...numbers.map(Number)));')}`);
    const fits: Part = { for: 'built and proven already', run: build('sub'), say: DONE };
    const { end, jobs, run: state } = await run({
      plan: [{ say: { tasks: PLAN.tasks.map((entry_) => (entry_.id === 'sub' ? { ...entry_, after: ['add'], scope: ['ops/sub.mjs', 'calc.mjs'] } : entry_)) } }],
      work: [fits, breaks, ...WORK.filter(({ for: about }) => !about!.includes('sub'))],
    });
    expect(end.status).toBe('succeeded');
    const again = jobs('work').find(({ prompt }) => prompt.includes('built and proven already'))!;
    expect(again.prompt).toMatch(/A check you do not see failed\. It is about: C1/u);
    expect(state.tree!.leaves.find(({ task: { id } }) => id === 'sub')).toMatchObject({ clashes: 1, state: { at: 'merged' } });
  }, 120_000);

  it('listens to a worker that left its task, and to a criterion nobody has', async () => {
    const { neg: _, ...rest } = { neg: 0, tasks: PLAN.tasks.filter(({ id }) => id !== 'neg') };
    const { end, jobs } = await run({
      plan: [{ say: rest }, { say: { tasks: [task('neg', { completes: ['C4'] })] } }, { say: { tasks: [] } }],
      work: [work('add', build('add'), { ...DONE, deviations: ['add takes strings too'], surprises: ['ops are loaded by name'] }), ...WORK.filter(({ for: about }) => !about!.includes('add'))],
    });
    expect(end.status).toBe('succeeded');
    expect(jobs('plan')[1]!.prompt).toMatch(/No task has these under "completes": C4/u);
    expect(jobs('plan')[2]!.prompt).toMatch(/add is merged\.[\s\S]*add takes strings too/u);
  }, 120_000);

  it('gives a part that is too big a planner of its own', async () => {
    const area = task('ops', { kind: 'area', goal: 'Build all operations.', scope: ['ops/**'], completes: ['C1', 'C2', 'C3', 'C4'] });
    const { end, run: state } = await run({
      plan: [
        { for: 'You plan only this part', say: { tasks: PARTS.map((name, index) => task(name, { after: [], completes: [`C${String(index + 1)}`] })) } },
        { say: { tasks: [CORE_TASK, area] } },
      ],
    });
    expect(end.status).toBe('succeeded');
    expect(state.tree!.leaves.map(({ task: { id } }) => id)).toEqual(['core', 'ops.add', 'ops.sub', 'ops.mul', 'ops.neg']);
    expect(state.tree!.areas.map(({ state: { at } }) => at)).toEqual(['done', 'done']);
  }, 120_000);

  it('hands over what is proven when a part cannot be built', async () => {
    const { end, run: state, project } = await run({
      plan: [{ say: PLAN }, { say: { tasks: [] } }],
      work: [work('neg', 'echo "export const run = (a) => a;" > ops/neg.mjs'), ...WORK.filter(({ for: about }) => !about!.includes('neg'))],
    });
    expect(end).toMatchObject({ status: 'partial', reason: expect.stringMatching(/^neg: /u) });
    expect(state.tree!.passing).toEqual(['add', 'sub', 'mul']);
    expect(git(project, 'ls-tree', '--name-only', 'ultra/r1:ops').split('\n')).toEqual(['add.mjs', 'mul.mjs', 'sub.mjs', 'zero.mjs']);
  }, 120_000);
});

describe('a plan', () => {
  const contract = { criteria: [{ id: 'C1', text: 'x', priority: 'must', proof: 'machine' }] } as unknown as Contract;

  it('is read from what models write', () => {
    const plan = parsePlan(`Sure:\n{"tasks": [{"id": "My Parser", "goal": "g", "scope": ["./src/parser", "../etc", "/lib/"], "completes": ["C1", "C9"], "after": "core", "proof": ["npm test"]}, {"id": "x"}], "drop": ["old"]}`, 'ui', contract)!;
    expect(plan.tasks).toMatchObject([{
      id: 'ui.my-parser', kind: 'leaf', scope: ['src/parser', 'src/parser/**', 'lib/**'], completes: ['C1'], after: ['ui.core'], proof: [{ command: 'npm test' }], risk: 'normal',
    }]);
    expect(plan.drop).toEqual([{ id: 'ui.old', reason: 'no longer needed' }]);
    expect(parsePlan('I would start with the parser.', 'root', contract)).toBeUndefined();
  });

  it('knows which scopes can meet', () => {
    expect(overlap(['src/a/**'], ['src/b/**', 'package.json'])).toBe(false);
    expect(overlap(['src/a.ts'], ['src/a.tsx'])).toBe(false);
    expect(overlap(['src/**'], ['src/a.ts'])).toBe(true);
    expect(overlap(['**/*.md'], ['src/a.ts'])).toBe(true);
  });
});
