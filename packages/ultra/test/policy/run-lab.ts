/** Whole runs with real git, real processes and real checks. Only the agents follow a script. */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { Engine, type EngineEvent, type EngineEventBody, type GovernorConfig, type InboxMessage } from '../../src/engine/index.js';
import { Git, leafExecutors, Processes, Worktrees, type AgentJob } from '../../src/node/index.js';
import { runPolicy, type RunInput } from '../../src/policy/index.js';
import { git, repository, tempDir } from '../node/helpers.js';
import { GOOD, type Part, type Play } from './leaf-lab.js';

const AGENT = fileURLToPath(new URL('../node/fixtures/fake-agent.mjs', import.meta.url));

export const GOAL = 'Write roman(n) in src/roman.mjs for 1 to 3999. Everything else throws a RangeError. Also add a command: node cli.mjs 14 prints XIV.';
export const CLI = `cat > cli.mjs <<'X'\nimport { roman } from './src/roman.mjs';\nconsole.log(roman(Number(process.argv[2])));\nX`;

export const criterion = (text: string, more: object = {}) => ({ text, priority: 'must', proof: 'machine', ...more });
export const VALUES = criterion('roman(n) returns the numeral for 1 to 3999');
export const ERRORS = criterion('roman(n) throws a RangeError for all other input');
export const COMMAND = criterion('node cli.mjs 14 prints XIV');
export const contractOf = (criteria: readonly object[], more: object = {}) =>
  ({ title: 'Roman numbers', criteria, interfaces: ['src/roman.mjs exports roman(n)', 'node cli.mjs <n>'], ...more });

export const write = (name: string, code: string): string => `mkdir -p ultra-judge/hidden ultra-judge/open; cat > ultra-judge/hidden/${name}.mjs <<'X'\n${code}\nX\n`;
export const VALUES_CHECK = write('values', `import { roman } from '../../src/roman.mjs';\nif (roman(1994) !== 'MCMXCIV') { console.log('SECRET 1994'); process.exit(1); }`);
export const ERRORS_CHECK = write('errors', `import { roman } from '../../src/roman.mjs';\ntry { roman(0); } catch (e) { process.exit(e instanceof RangeError ? 0 : 1); }\nprocess.exit(1);`);
export const COMMAND_CHECK = write('command', `import { execSync } from 'node:child_process';\nif (execSync('node cli.mjs 14').toString().trim() !== 'XIV') process.exit(1);`);
export const check = (id: string, about: string) => ({ id, criterion: about, command: `node ultra-judge/hidden/${id}.mjs`, hidden: true });

export const JUDGE: Part = {
  run: VALUES_CHECK + ERRORS_CHECK + COMMAND_CHECK,
  say: { checks: [check('values', 'C1'), check('errors', 'C2'), check('command', 'C3')] },
};
const CONTRACT: Part = { say: contractOf([VALUES, ERRORS, COMMAND]) };
export const DONE = { done: ['everything works'] };
export const approve = (count: number): Part => ({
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

const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test', lint: 'exit 1' } }),
  'src/roman.mjs': 'export const roman = undefined;\n',
  'test/old.test.mjs': "import { test } from 'node:test';\ntest('old', () => {});\n",
};

export async function play(change: Play, input: Partial<RunInput> = {}, messages: readonly (InboxMessage & { readonly during?: string })[] = [], usd = 50, files: Record<string, string> = PROJECT, after: readonly (InboxMessage | ((project: string) => void))[] = [], governor: Partial<GovernorConfig> = {}) {
  const project = repository(files);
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
    allowRedBaseline: true,
    ...input,
  };
  append({ type: 'run.created', runId: 'r1', limits: { usd, tokens: null, requests: null, deadline: null }, input: start }, 1);
  // Messages arrive once the run rests, as from somebody who has read the question, or when a step begins.
  const waiting = [...messages];
  const inbox: InboxMessage[] = [];
  const options = {
    policy: runPolicy,
    executors: leafExecutors({
      workspaces, git: new Git(project), judges: path.join(state, 'judges'),
      host: [process.execPath, AGENT, path.join(state, 'play.json'), notes],
    }),
    log: { read: () => [...log], append },
    governor: { roles: { default: [{ model: 'cheap', endpoint: 'free' }, { model: 'other', endpoint: 'free' }] }, endpoints: [], agents: 4, checks: 3, reserve: 0.25, ...governor },
    clock: { now: Date.now },
    waker: { wait: () => new Promise<undefined>(() => {}) },
    inbox: {
      list: () => {
        const due = waiting.findIndex(({ during }) => during && log.some((event) => event.type === 'effect.intent' && event.action.key === during));
        if (due >= 0) inbox.push(...waiting.splice(due, 1));
        return [...inbox];
      },
      done: (id: string) => void inbox.splice(inbox.findIndex((message) => message.id === id), 1),
      changed: () => new Promise<void>((resolve) => {
        if (log.at(-1)!.type !== 'rest.started' || waiting.length === 0 || waiting[0]!.during) return;
        inbox.push(waiting.shift()!);
        resolve();
      }),
    },
    probe: { probe: () => Promise.resolve(true) },
  };
  let engine = new Engine(options);
  let end = await engine.run();
  // What the user does once the run has ended. Every message starts a new supervisor.
  for (const step of after) {
    if (typeof step === 'function') {
      step(project);
      continue;
    }
    inbox.push(step);
    engine = new Engine(options);
    end = await engine.run();
  }
  const jobs = (role: keyof Play): AgentJob[] =>
    readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).sort()
      .map((name) => JSON.parse(readFileSync(path.join(notes, name), 'utf8')) as AgentJob);
  const run = engine.policyState!;
  // Reading the log again gives the same state: this is what a restart does.
  expect(new Engine(options).policyState).toEqual(run);
  return { end, run, jobs, project, log, branch: git(project, 'branch', '--list', 'ultra/*').trim() };
}
