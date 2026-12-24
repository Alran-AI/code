/** A benchmark is only worth something if its graders and its counting are right. */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { count, startProxy } from '../scripts/ultra-bench/proxy.mjs';
import { together } from '../scripts/ultra-bench/run.mjs';
import { table } from '../scripts/ultra-bench/table.mjs';
import { ANSWERS, TASKS } from '../scripts/ultra-bench/tasks.mjs';

const cleanup = [];
afterEach(() => cleanup.splice(0).forEach((undo) => undo()));
const canIsolate = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true']).status === 0;

async function graded(name, answer, more = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ultra-bench-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const [dir, scratch] = [path.join(root, 'project'), path.join(root, 'scratch')];
  mkdirSync(dir);
  mkdirSync(scratch);
  await TASKS[name].prepare(dir, {});
  for (const [file, content] of Object.entries(answer)) writeFileSync(path.join(dir, file), content);
  return TASKS[name].grade(dir, { scratch, ...more });
}

const REPORT = (separator, total) => `
import { readFileSync } from 'node:fs';
let text;
try { text = readFileSync(process.argv[2], 'utf8'); } catch (error) { console.error(error.message); process.exit(1); }
const months = new Map();
const print = (name, [plus, minus]) => console.log(name, (plus / 100).toFixed(2), (minus / 100).toFixed(2), ((plus + minus) / 100).toFixed(2));
for (const line of text.trim().split('\\n').slice(1)) {
  const cells = line.split('${separator}');
  const cents = Number(cells.at(-1).replace(/[.,]/gu, ''));
  const month = cells[0].split('.').slice(1).reverse().join('-');
  const sums = months.get(month) ?? [0, 0];
  sums[cents < 0 ? 1 : 0] += cents;
  months.set(month, sums);
}
const all = [...months].sort(([a], [b]) => (a < b ? -1 : 1));
for (const [name, sums] of all) print(name, sums);
${total ? "print('total', all.reduce(([a, b], [, [c, d]]) => [a + c, b + d], [0, 0]));" : ''}
`;

describe.runIf(canIsolate)('the graders', () => {
  it('bank: accepts what the files really need, and not what the goal claims', async () => {
    expect(await graded('assumption', { 'report.mjs': REPORT(';', false) })).toMatchObject({ solved: true, score: 1 });
    expect((await graded('assumption', { 'report.mjs': REPORT(',', false) })).solved).toBe(false);
    expect((await graded('assumption', {})).solved).toBe(false);
  });

  it('bank with steering: wants the line that was asked for later', async () => {
    expect(await graded('endure', { 'report.mjs': REPORT(';', true) }, { steered: true })).toMatchObject({ solved: true, heard: true });
    expect(await graded('endure', { 'report.mjs': REPORT(';', false) }, { steered: true })).toMatchObject({ solved: false, heard: false });
  });

  it('hunt: counts found, missed and false alarms', async () => {
    expect(await graded('hunt', { 'findings.json': ANSWERS.hunt() })).toMatchObject({ solved: true, score: 1, missed: 0, falseAlarms: 0 });
    const some = [...JSON.parse(ANSWERS.hunt()).slice(0, 6), { file: 'src/types.ts', line: 1, what: 'nothing' }];
    expect(await graded('hunt', { 'findings.json': JSON.stringify(some) })).toMatchObject({ solved: false, found: 6, missed: 6, falseAlarms: 1 });
    expect(await graded('hunt', {})).toMatchObject({ solved: false, score: 0, found: 0 });
    expect(await graded('hunt', { 'findings.json': 'not json' })).toMatchObject({ solved: false, score: 0 });
  });

  it('port: compares with the module itself', async () => {
    // Only a test may ask the old module for the answer.
    const cheat = `import subprocess, sys
code = "import { guardFixDiff } from './src/diff-guard.ts'; let t = ''; for await (const c of process.stdin.setEncoding('utf8')) t += c; console.log(JSON.stringify(JSON.parse(t).map(guardFixDiff)))"
sys.stdout.write(subprocess.run(['node', '--input-type=module', '-e', code], input=sys.stdin.read(), capture_output=True, text=True).stdout)
`;
    const right = await graded('port', { 'diff_guard.py': cheat });
    expect(right).toMatchObject({ solved: true, score: 1 });
    expect(right.of).toBeGreaterThan(right.corners);
    const lazy = 'import json, sys\nprint(json.dumps([{"ok": True, "violations": []} for _ in json.load(sys.stdin)]))\n';
    const wrong = await graded('port', { 'diff_guard.py': lazy });
    expect(wrong.solved).toBe(false);
    expect(wrong.score).toBeLessThan(0.7);
  }, 120_000);
});

describe('the proxy', () => {
  async function upstream(answer) {
    const seen = [];
    const server = createServer((request, response) => {
      seen.push(request);
      request.resume().once('end', () => response.end(JSON.stringify(answer)));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => server.close());
    return { baseURL: `http://127.0.0.1:${server.address().port}/v1`, seen };
  }
  const ask = (proxy, model = 'm') => fetch(`${proxy.url('p')}/chat/completions`, { method: 'POST', body: JSON.stringify({ model }) });

  it('adds the key, counts, and refuses once the money is spent', async () => {
    const { baseURL, seen } = await upstream({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } });
    const proxy = await startProxy({ providers: { p: { baseURL, apiKey: 'the-key', models: { m: { cost: { input: 1, output: 2 } } } } }, limit: 1.5 });
    cleanup.push(proxy.close);
    expect([(await ask(proxy)).status, (await ask(proxy)).status, (await ask(proxy)).status]).toEqual([200, 200, 402]);
    expect(seen[0].headers.authorization).toBe('Bearer the-key');
    expect(seen).toHaveLength(2);
    expect(proxy.used).toMatchObject({ usd: 2, tokens: 2_000_000, requests: 2, refused: 1 });
  });

  it('produces the same trouble for the same seed', async () => {
    const { baseURL } = await upstream({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const course = async () => {
      const proxy = await startProxy({ providers: { p: { baseURL } }, limit: 1, faults: { seed: 4, throttled: 0.3, broken: 0.2 } });
      cleanup.push(proxy.close);
      const codes = [];
      for (let call = 0; call < 20; call += 1) codes.push((await ask(proxy)).status);
      return codes;
    };
    const first = await course();
    expect(new Set(first)).toEqual(new Set([200, 429, 500]));
    expect(await course()).toEqual(first);
  });

  it('prefers the reported cost and estimates what is not reported', () => {
    const used = { usd: 0, tokens: 0, requests: 0 };
    count(used, 'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.25,"details":{"a":1}}}\n', 400, { input: 9, output: 9 });
    expect(used).toEqual({ usd: 0.25, tokens: 15, requests: 1 });
    count(used, 'x'.repeat(400), 400, { input: 1, output: 1 });
    expect(used.tokens).toBe(215);
    expect(used.usd).toBeCloseTo(0.2502);
  });
});

it('counts the workers that were busy in the same moment', () => {
  const start = (key, kind = 'work') => ({ type: 'effect.intent', action: { key, kind } });
  const end = (key) => ({ type: 'effect.result', key });
  expect(together([start('a'), start('look', 'look'), start('b'), end('a'), start('c'), end('b'), end('c')])).toBe(2);
});

it('shows how many trials there were and how far they are apart', () => {
  const trial = { task: 'hunt', arm: 'ultra', usd: 0, tokens: 1_000_000, minutes: 10, help: 0 };
  const shown = table([{ ...trial, score: 0.5, solved: false }, { ...trial, score: 1, solved: true }, { ...trial, arm: 'single', score: 0.25, solved: false }]);
  expect(shown).toContain('| hunt | ultra | 2 | 75.0 % (50.0 % to 100.0 %) | 1 of 2 |');
  expect(shown).toContain('| hunt | single | 1 | 25.0 % |');
});
