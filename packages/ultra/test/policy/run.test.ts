import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Engine, type EngineEvent, type EngineEventBody, type InboxMessage } from '../../src/engine/index.js';
import { Git, leafExecutors, Processes, Worktrees, type AgentJob } from '../../src/node/index.js';
import { runPolicy, standing, type RunInput } from '../../src/policy/index.js';
import { git, repository, tempDir } from '../node/helpers.js';
import { GOOD, type Part, type Play } from './leaf-lab.js';

const AGENT = fileURLToPath(new URL('../node/fixtures/fake-agent.mjs', import.meta.url));

const GOAL = 'Write roman(n) in src/roman.mjs for 1 to 3999. Everything else throws a RangeError. Also add a command: node cli.mjs 14 prints XIV.';
const CLI = `cat > cli.mjs <<'X'\nimport { roman } from './src/roman.mjs';\nconsole.log(roman(Number(process.argv[2])));\nX`;

const criterion = (text: string, more: object = {}) => ({ text, priority: 'must', proof: 'machine', ...more });
const VALUES = criterion('roman(n) returns the numeral for 1 to 3999');
const ERRORS = criterion('roman(n) throws a RangeError for all other input');
const COMMAND = criterion('node cli.mjs 14 prints XIV');
const contractOf = (criteria: readonly object[], more: object = {}) =>
  ({ title: 'Roman numbers', criteria, interfaces: ['src/roman.mjs exports roman(n)', 'node cli.mjs <n>'], ...more });

const write = (name: string, code: string): string => `mkdir -p ultra-judge/hidden ultra-judge/open; cat > ultra-judge/hidden/${name}.mjs <<'X'\n${code}\nX\n`;
const VALUES_CHECK = write('values', `import { roman } from '../../src/roman.mjs';\nif (roman(1994) !== 'MCMXCIV') { console.log('SECRET 1994'); process.exit(1); }`);
const ERRORS_CHECK = write('errors', `import { roman } from '../../src/roman.mjs';\ntry { roman(0); } catch (e) { process.exit(e instanceof RangeError ? 0 : 1); }\nprocess.exit(1);`);
const COMMAND_CHECK = write('command', `import { execSync } from 'node:child_process';\nif (execSync('node cli.mjs 14').toString().trim() !== 'XIV') process.exit(1);`);
const check = (id: string, about: string) => ({ id, criterion: about, command: `node ultra-judge/hidden/${id}.mjs`, hidden: true });

const JUDGE: Part = {
  run: VALUES_CHECK + ERRORS_CHECK + COMMAND_CHECK,
  say: { checks: [check('values', 'C1'), check('errors', 'C2'), check('command', 'C3')] },
};
const CONTRACT: Part = { say: contractOf([VALUES, ERRORS, COMMAND]) };
const DONE = { done: ['everything works'] };
const approve = (count: number): Part => ({
  say: { checked: Array.from({ length: count }, (_, index) => ({ criterion: `C${String(index + 1)}`, evidence: 'ran it and saw what the criterion says' })), findings: [] },
});
const PLAY: Play = {
  contract: [CONTRACT],
  gaps: [{ say: { missing: [], wrong: [] } }],
  judge: [JUDGE],
  mistrust: [{ say: { problems: [] } }],
  work: [{ run: `${GOOD}\n${CLI}`, say: DONE }],
  diff: [approve(3)],
  behaviour: [approve(3)],
  request: [approve(3)],
};

async function play(change: Play, input: Partial<RunInput> = {}, messages: readonly InboxMessage[] = [], usd = 50) {
  const project = repository({
    'package.json': JSON.stringify({ scripts: { test: 'node --test', lint: 'exit 1' } }),
    'src/roman.mjs': 'export const roman = undefined;\n',
    'test/old.test.mjs': "import { test } from 'node:test';\ntest('old', () => {});\n",
  });
  const state = tempDir();
  const notes = path.join(state, 'notes');
  mkdirSync(notes);
  writeFileSync(path.join(state, 'play.json'), JSON.stringify({ ...PLAY, ...change }));
  const workspaces = new Worktrees({ repository: project, root: tempDir(), processes: new Processes(path.join(state, 'effects')) });
  const estimate = { usd: 0.1, tokens: 1_000, requests: 10 };
  const log: EngineEvent[] = [];
  const append = (body: EngineEventBody, at: number): EngineEvent => {
    log.push(JSON.parse(JSON.stringify({ ...body, seq: log.length + 1, at })) as EngineEvent);
    return log.at(-1)!;
  };
  const start: RunInput = {
    goal: GOAL,
    base: git(project, 'rev-parse', 'HEAD'),
    gates: [{ id: 'test', command: 'npm test' }, { id: 'lint', command: 'npm run lint' }],
    ask: false,
    estimates: { work: estimate, look: estimate },
    ...input,
  };
  append({ type: 'run.created', runId: 'r1', limits: { usd, tokens: null, requests: null, deadline: null }, input: start }, 1);
  // Messages arrive once the run rests, as from somebody who has read the question.
  const waiting = [...messages];
  const inbox: InboxMessage[] = [];
  const options = {
    policy: runPolicy,
    executors: leafExecutors({
      workspaces, git: new Git(project), judges: path.join(state, 'judges'),
      host: [process.execPath, AGENT, path.join(state, 'play.json'), notes],
    }),
    log: { read: () => [...log], append },
    governor: { roles: { default: [{ model: 'cheap', endpoint: 'free' }, { model: 'other', endpoint: 'free' }] }, endpoints: [], agents: 3, checks: 1, reserve: 0.25 },
    clock: { now: Date.now },
    waker: { wait: () => new Promise<undefined>(() => {}) },
    inbox: {
      list: () => [...inbox],
      done: (id: string) => void inbox.splice(inbox.findIndex((message) => message.id === id), 1),
      changed: () => new Promise<void>((resolve) => {
        if (log.at(-1)!.type !== 'rest.started' || waiting.length === 0) return;
        inbox.push(waiting.shift()!);
        resolve();
      }),
    },
    probe: { probe: () => Promise.resolve(true) },
  };
  const engine = new Engine(options);
  const end = await engine.run();
  const jobs = (role: keyof Play): AgentJob[] =>
    readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).sort()
      .map((name) => JSON.parse(readFileSync(path.join(notes, name), 'utf8')) as AgentJob);
  const run = engine.policyState!;
  // Reading the log again gives the same state: this is what a restart does.
  expect(new Engine(options).policyState).toEqual(run);
  return { end, run, jobs, project, log, branch: git(project, 'branch', '--list', 'ultra/*').trim() };
}

describe.concurrent('a whole run', () => {
  it('goes from a sentence to a branch, and touches nothing else', async () => {
    const { end, run, project, branch, jobs } = await play({});
    expect(end).toEqual({ status: 'succeeded', reason: 'all 3 criteria hold' });
    expect(branch).toBe('ultra/r1');
    expect(git(project, 'show', '--stat', '--format=', 'ultra/r1')).not.toMatch(/judge/u);
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(project, 'diff', '--name-only', 'main', 'ultra/r1').split('\n')).toEqual(['cli.mjs', 'src/roman.mjs']);
    expect(standing(run).map(({ state }) => state)).toEqual(['checked', 'checked', 'checked']);
    // What was red before is written down and not held against the run.
    expect(run.before).toMatchObject({ red: ['lint'] });
    expect(JSON.stringify(jobs('work'))).not.toMatch(/1994|hidden\/values/u);
  }, 60_000);

  it('does not succeed when all tests are green and a feature is missing', async () => {
    // The judge forgot the command, every check is green, and the builder is proud.
    const forgetful: Part = { run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } };
    const missing = {
      checked: approve(2).say,
      findings: [{ title: 'node cli.mjs does not exist', why: 'the request asks for it', blocking: true, proof: { script: 'test -f cli.mjs || echo "DEFECT: there is no cli.mjs"' } }],
    };
    const { end, run, jobs } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      judge: [forgetful],
      work: [{ run: GOOD, say: DONE }],
      diff: [approve(2)],
      behaviour: [approve(2)],
      request: [{ say: missing }],
      refute: [{ say: { verdicts: [{ finding: 1, verdict: 'real', reason: 'the request names the command' }] } }],
    });
    expect(run.leaves[0]!.stage.at).toBe('proven');
    expect(end.status).toBe('partial');
    expect(end.reason).toMatch(/cli\.mjs does not exist/u);
    expect(jobs('work')[1]!.prompt).toContain('DEFECT: there is no cli.mjs');
  }, 60_000);

  it('lets a later worker build what the acceptance missed', async () => {
    const missing = { checked: [], findings: [{ title: 'no command', why: 'asked for', blocking: true, proof: { script: 'test -f cli.mjs || echo DEFECT: missing' } }] };
    const { end, project } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      judge: [{ run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } }],
      work: [{ run: GOOD, say: DONE }, { run: CLI, say: DONE }],
      request: [{ say: missing }, approve(2)],
      refute: [{ say: { verdicts: [] } }],
    });
    expect(end.status).toBe('succeeded');
    expect(git(project, 'diff', '--name-only', 'main', 'ultra/r1').split('\n')).toEqual(['cli.mjs', 'src/roman.mjs']);
  }, 60_000);

  it('adds a requirement the first model left out, but only with a real quote', async () => {
    const { run } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      gaps: [{ say: { missing: [
        { quote: 'node cli.mjs 14  prints XIV', text: 'node cli.mjs 14 prints XIV', proof: 'machine' },
        { quote: 'must be fast', text: 'it converts a million numbers per second', proof: 'machine' },
      ], wrong: [] } }],
    });
    const { contract } = run;
    expect(contract.at === 'ready' && contract.contract.criteria.map(({ text }) => text)).toEqual([VALUES.text, ERRORS.text, COMMAND.text]);
  }, 60_000);

  it('does not trust a check that passes before anything is built', async () => {
    const lazy: Part = { run: write('values', '') + ERRORS_CHECK + COMMAND_CHECK, say: JUDGE.say };
    const { end, run, jobs } = await play({ judge: [lazy, JUDGE] });
    expect(end.status).toBe('succeeded');
    expect(jobs('judge')[1]!.prompt).toMatch(/values: it passes although nothing has been built/u);
    expect(run.judge).toMatchObject({ at: 'ready', version: 2 });
    // One that never learns is left out, and the report does not call it checked.
    const never = await play({ judge: [lazy] });
    expect(standing(never.run).map(({ state }) => state)).toEqual(['reviewed', 'checked', 'checked']);
  }, 60_000);

  it('corrects a wrong check when an arbiter finds it, instead of bending the product', async () => {
    const wrong: Part = { run: write('values', `import { roman } from '../../src/roman.mjs';\nif (roman(4) !== 'IIII') process.exit(1);`) + ERRORS_CHECK + COMMAND_CHECK, say: JUDGE.say };
    const { end, run, jobs } = await play({
      judge: [wrong, JUDGE],
      dispute: [{ say: { checks: [{ id: 'values', fault: 'check', reason: 'the numeral of 4 is IV, the check wants IIII' }] } }],
    });
    expect(end.status).toBe('succeeded');
    expect(jobs('judge')[1]!.prompt).toMatch(/the check wants IIII/u);
    expect(run.leaves).toHaveLength(1);
    expect(run.leaves[0]!.spec.judge).toBe('v2');
  }, 60_000);

  it('asks once, waits without work, and starts over when the answer changes the goal', async () => {
    const questions = [{ question: 'Lower case too?', options: ['yes', 'no'], default: 'no' }];
    const asking: Play = { contract: [{ say: contractOf([VALUES, ERRORS, COMMAND], { questions }) }] };
    const answered = await play(asking, { ask: true }, [{ id: 'm1', kind: 'answer', body: { Q1: 'yes' } }]);
    expect(answered.end.status).toBe('succeeded');
    expect(answered.log.filter(({ type }) => type === 'rest.started')).toHaveLength(1);
    expect(answered.jobs('contract')[1]!.prompt).toContain('Lower case too? yes');
    const silent = await play(asking);
    expect(silent.jobs('contract')).toHaveLength(1);
    expect(silent.jobs('work')[0]!.prompt).toContain('Lower case too? no (default)');
  }, 60_000);

  it('ends honestly when the limits are reached', async () => {
    // 0.01 per call: enough for the plan, not for a worker.
    const { end, branch } = await play({}, {}, [], 0.15);
    expect(end).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/limits/u) });
    expect(branch).toBe('');
  }, 60_000);
});
