import { describe, expect, it } from 'vitest';
import { amended, parseInsight, statements, type Contract } from '../../src/policy/index.js';
import type { Part, Play } from './leaf-lab.js';
import { approve, check, contractOf, criterion, play, write } from './run-lab.js';

const GOAL = 'node total.mjs prints the sum of all amounts in data/bank.csv.';
const FILES = { 'data/bank.csv': 'date;text;amount\n2026-01-02;Rent;-700.50\n2026-01-03;Salary, December;2000\n' };
const DONE = { done: ['total.mjs prints the sum'] };
/** What the contract takes for granted, and what is really in the file. */
const WRONG = 'data/bank.csv has the columns date, amount, separated by commas';
const TRUE = 'data/bank.csv has the columns date, text, amount, separated by semicolons';

const total = (separator: string, column: number): string => `cat > total.mjs <<'X'
import { readFileSync } from 'node:fs';
const rows = readFileSync('data/bank.csv', 'utf8').trim().split('\\n').slice(1);
console.log(rows.reduce((sum, row) => sum + Number(row.split('${separator}')[${String(column)}]), 0).toFixed(2));
X`;
const CHECK = write('total', `import { execSync } from 'node:child_process';\nif (execSync('node total.mjs').toString().trim() !== '1299.50') process.exit(1);`);
const TASK = { id: 'total', goal: 'Write total.mjs.', completes: ['C1'], scope: ['total.mjs'], risk: 'low' };
const insight = (evidence: object): Part => ({ say: { wrong: [{ id: 'S1', truth: TRUE, evidence: [evidence] }], advice: 'Split at semicolons.' } });
const SEEN = insight({ command: 'head -1 data/bank.csv', expect: '^date;text;amount$' });

const BANK: Play = {
  contract: [{ say: contractOf([criterion('node total.mjs prints the sum of the amounts')], { title: 'total', interfaces: [WRONG, 'node total.mjs'] }) }],
  judge: [{ run: CHECK, say: { checks: [check('total', 'C1')] } }],
  plan: [{ say: { tasks: [TASK] } }],
  // Everybody believes what they are told; only the corrected statement leads to the right program.
  work: [{ for: TRUE, run: total(';', 2), say: DONE }, { run: total(',', 1), say: DONE }],
  dispute: [{ say: { checks: [{ id: 'total', fault: 'program', reason: 'the program prints NaN instead of a sum' }] } }],
  behaviour: [approve(1)],
  request: [approve(1)],
};
const run = (change: Play) => play({ ...BANK, ...change }, { goal: GOAL, gates: [] }, [], 50, FILES);

describe.concurrent('stepping back', () => {
  it('finds the wrong assumption all workers were given, corrects it for everybody, and succeeds', async () => {
    const { end, run: state, jobs } = await run({ outsider: [SEEN] });
    expect(end.status).toBe('succeeded');
    expect(state.tree!.amendments).toEqual([{ contract: true, said: WRONG, truth: `${TRUE} (corrected)`, evidence: ['head -1 data/bank.csv'] }]);
    // Asked once, with everything that was tried, and without a hidden check.
    expect(jobs('outsider')).toHaveLength(1);
    expect(jobs('outsider')[0]!.prompt).toMatch(/S1: data\/bank\.csv has the columns date, amount[\s\S]*Attempt 1 \(first\)/u);
    expect(jobs('outsider')[0]!.prompt).not.toContain('1299.50');
    // The judge and the planner hear about it as well.
    expect(jobs('judge').at(-1)!.prompt).toContain(`the contract said "${WRONG}"`);
    expect(jobs('plan').at(-1)!.prompt).toContain('A machine has confirmed what is true');
    expect(jobs('work').at(-1)!.prompt).not.toContain(WRONG);
  }, 120_000);

  it('corrects nothing without evidence, and ends with the question only the user can answer', async () => {
    const { say } = insight({ command: 'grep -q semicolon data/bank.csv' });
    const { end, run: state, jobs } = await run({ outsider: [{ say: { ...(say as object), question: 'Which export of the bank is meant?' } }] });
    expect(end).toMatchObject({ status: 'blocked', reason: expect.stringContaining('Which export of the bank is meant?') });
    expect(state.tree!.amendments).toEqual([]);
    expect(jobs('plan').at(-1)!.prompt).toContain('this is only a suspicion');
  }, 120_000);

  it('lets two workers go different ways once several attempts have failed', async () => {
    const { end, jobs, run: state } = await run({
      work: [{ for: 'different at its core', run: total(';', 2), say: DONE }, { run: `sleep 0.3; ${total(',', 1)}`, say: DONE }],
    });
    expect(end.status).toBe('succeeded');
    expect(jobs('outsider')).toHaveLength(0);
    const [node] = state.tree!.leaves;
    expect(node!.past.map(({ spec }) => spec.id)).toEqual(['build/total', 'build/total+']);
  }, 120_000);
});

describe('what can be corrected', () => {
  const contract = {
    goal: 'g', interfaces: ['node a.mjs'],
    decisions: [
      { id: 'D1', question: 'Which currency?', value: 'Euro', source: 'default' },
      { id: 'D2', question: 'Which year?', value: '2025', source: 'user' },
    ],
  } as unknown as Contract;

  it('is what Ultra decided by itself, never what the user said', () => {
    const said = statements(contract, [{ id: 'D1', text: 'amounts are cents', reason: 'r', area: 'root' }]);
    expect(said.map(({ text }) => text)).toEqual(['Which currency? Euro (default)', 'node a.mjs', 'amounts are cents']);
    const amendment = (from: string, truth: string) => ({ contract: true, said: from, truth, evidence: [] });
    const changed = amended(contract, [
      amendment('Which currency? Euro (default)', 'Which currency? Franken (corrected)'),
      amendment('Which currency? Franken (corrected)', 'Which currency? Dollar (corrected)'),
      amendment('Which year? 2025', 'Which year? 2024'),
    ]);
    expect(changed.decisions).toEqual([
      { id: 'D1', question: 'Which currency?', value: 'Dollar', source: 'default', corrected: true },
      { id: 'D2', question: 'Which year?', value: '2025', source: 'user' },
    ]);
  });

  it('needs a known statement, another text and evidence', () => {
    const said = [{ id: 'S1', text: 'the sky is green' }];
    const read = (entry: object) => parseInsight(JSON.stringify({ wrong: [entry], advice: 'look up' }), said)!.corrections;
    expect(read({ id: 'S1', truth: 'the sky is blue', evidence: [{ command: 'cat sky' }] })).toHaveLength(1);
    expect(read({ id: 'S1', truth: 'the sky is blue' })).toEqual([]);
    expect(read({ id: 'S1', truth: 'the sky is green', evidence: [{ command: 'cat sky' }] })).toEqual([]);
    expect(read({ id: 'S9', truth: 'the sky is blue', evidence: [{ command: 'cat sky' }] })).toEqual([]);
    expect(parseInsight('No idea.', said)).toBeUndefined();
  });
});
