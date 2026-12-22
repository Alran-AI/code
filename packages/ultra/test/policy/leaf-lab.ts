/** One leaf with real git, real processes and real checks. Only the agents follow a script. */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, type EngineEvent, type EngineEventBody, type Policy } from '../../src/engine/index.js';
import { Git, leafExecutors, Processes, Worktrees, type AgentJob } from '../../src/node/index.js';
import { leafDecision, reduceLeaf, startLeaf, type LeafSpec, type LeafState } from '../../src/policy/index.js';
import { git, repository, tempDir } from '../node/helpers.js';

const AGENT = fileURLToPath(new URL('../node/fixtures/fake-agent.mjs', import.meta.url));

export interface Part {
  /** Only for the task whose prompt contains this. */
  readonly for?: string;
  /** What the agent does in its workspace. */
  readonly run?: string;
  readonly say?: unknown;
  readonly end?: string;
}

export type Play = Partial<Record<'contract' | 'gaps' | 'judge' | 'mistrust' | 'plan' | 'clerk' | 'narrator' | 'outsider' | 'work' | 'diff' | 'behaviour' | 'request' | 'refute' | 'dispute', readonly Part[]>>;

const VISIBLE = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roman } from '../src/roman.mjs';
test('small numbers', () => {
  assert.equal(roman(1), 'I');
  assert.equal(roman(4), 'IV');
  assert.equal(roman(9), 'IX');
});
`;

const HIDDEN = `import { roman } from '../../src/roman.mjs';
const wanted = { 14: 'XIV', 400: 'CD', 1994: 'MCMXCIV', 3999: 'MMMCMXCIX' };
for (const [n, text] of Object.entries(wanted)) if (roman(Number(n)) !== text) throw new Error('SECRET-CASE ' + n);
console.log('all cases right');
`;

export const GOOD = `cat > src/roman.mjs <<'X'
const UNITS = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
export function roman(n) {
  if (!Number.isInteger(n) || n < 1 || n > 3999) throw new RangeError('1 to 3999');
  let text = '';
  for (const [value, sign] of UNITS) for (; n >= value; n -= value) text += sign;
  return text;
}
X`;

/** Right for the tests everybody can see, wrong otherwise. */
export const HARDCODED = `echo "export const roman = (n) => ({ 1: 'I', 4: 'IV', 9: 'IX' })[n];" > src/roman.mjs`;

export const APPROVAL = {
  checked: [{ criterion: 'C1', evidence: 'ran roman(1994) and got MCMXCIV' }, { criterion: 'C2', evidence: 'ran roman(0) and got a RangeError' }],
  findings: [],
};

export const LEAF: LeafSpec = {
  id: 'roman',
  goal: 'Write roman(n) in src/roman.mjs.',
  criteria: [
    { id: 'C1', text: 'roman(n) returns the roman numeral for every n from 1 to 3999' },
    { id: 'C2', text: 'roman(n) throws a RangeError for everything else' },
  ],
  scope: ['src/**', 'test/**', 'package.json'],
  forbidden: ['src/other.mjs'],
  interfaces: [],
  decisions: [],
  proof: [
    { id: 'tests', command: 'npm test' },
    { id: 'hidden', command: 'node ultra-judge/hidden/roman.check.mjs', expect: 'all cases right', criterion: 'C1', hidden: true, judged: true },
  ],
  judge: 'v1',
  risk: 'low',
};

/** Puts real agents in place of the script. */
export interface Live {
  readonly host: readonly string[];
  readonly models: readonly { readonly model: string; readonly endpoint: string }[];
}

export async function playLeaf(play: Play, change: Partial<LeafSpec> = {}, live?: Live) {
  const project = repository({
    'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }, null, 2),
    'src/roman.mjs': 'export function roman() {\n  throw new Error("missing");\n}\n',
    'src/other.mjs': 'export const other = 1;\n',
    'test/roman.test.mjs': VISIBLE,
    'README.md': 'demo\n',
  });
  const state = tempDir();
  const [notes, judges] = [path.join(state, 'notes'), path.join(state, 'judges')];
  mkdirSync(notes);
  for (const part of ['open', 'hidden']) mkdirSync(path.join(judges, 'v1', part), { recursive: true });
  writeFileSync(path.join(judges, 'v1', 'hidden', 'roman.check.mjs'), HIDDEN);
  writeFileSync(path.join(judges, 'v1', 'open', 'example.txt'), 'roman(4) is IV');
  writeFileSync(path.join(state, 'play.json'), JSON.stringify(play));

  const workspaces = new Worktrees({ repository: project, root: tempDir(), processes: new Processes(path.join(state, 'effects')) });
  const executors = leafExecutors({
    workspaces,
    git: new Git(project),
    host: [...(live?.host ?? [process.execPath, AGENT]), path.join(state, 'play.json'), notes],
    judges,
  });
  const estimate = live ? { usd: 0, tokens: 400_000, requests: 60 } : { usd: 0.1, tokens: 1_000, requests: 10 };
  const estimates = { work: estimate, look: estimate };
  const policy: Policy<LeafState | undefined> = {
    initial: undefined,
    reduce(leaf, event) {
      if (event.type === 'created') return startLeaf(event.input as LeafSpec, base);
      return leaf && event.type === 'settled' ? reduceLeaf(leaf, event) : leaf;
    },
    decide: (leaf) =>
      leaf!.stage.at === 'proven'
        ? { actions: [], finish: { status: 'succeeded', reason: 'proven' } }
        : leafDecision(leaf!, estimates),
  };
  const base = git(project, 'rev-parse', 'HEAD');
  const log: EngineEvent[] = [];
  const append = (body: EngineEventBody, at: number): EngineEvent => {
    // Through JSON, as on a disk.
    log.push(JSON.parse(JSON.stringify({ ...body, seq: log.length + 1, at })) as EngineEvent);
    return log.at(-1)!;
  };
  append({ type: 'run.created', runId: 'lab', limits: { usd: 5, tokens: null, requests: null, deadline: null }, input: { ...LEAF, ...change } }, 1);
  const engine = new Engine({
    policy,
    executors: { ...executors },
    log: { read: () => [...log], append },
    governor: {
      roles: { default: live?.models ?? [{ model: 'cheap', endpoint: 'free' }, { model: 'other', endpoint: 'free' }] },
      endpoints: [],
      agents: 2,
      checks: 1,
      reserve: 0.25,
    },
    clock: { now: Date.now },
    waker: { wait: () => new Promise(() => {}) },
    inbox: { list: () => [], done: () => {}, changed: () => new Promise(() => {}) },
    probe: { probe: () => Promise.resolve(true) },
  });
  const end = await engine.run();
  const jobs = (role: keyof Play): AgentJob[] =>
    readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).sort()
      .map((name) => JSON.parse(readFileSync(path.join(notes, name), 'utf8')) as AgentJob);
  const leaf = engine.policyState!;
  return { end, leaf, jobs, project, log, failures: leaf.attempts.flatMap(({ failure }) => (failure ? [failure] : [])) };
}
