/** `alran ultra` from the goal to the report: real processes, real git, only the agents follow a script. */

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normalizeUltraArgv, registerUltraCommand } from '../../src/cli/ultra-command.js';
import { findRun, isDriven, keeper, modelRefs, parseBudget, parseDeadline, priceNote, priceOf, readRun, runsOf, startRun } from '../../src/cli/ultra-runs.js';
import { UltraFlow } from '../../src/tui/features/ultra/ultra-flow.js';
import type { Component } from '../../src/tui/rendering/component.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const CHECKED = { checked: [{ criterion: 'C1', evidence: 'read the file and it says hello' }], findings: [] };
const PLAY = {
  contract: [{ say: { title: 'hello', criteria: [{ text: 'hello.txt contains hello', priority: 'must', proof: 'machine' }], interfaces: ['hello.txt'], questions: [{ question: 'Which language?', options: ['English', 'German'], default: 'English' }] } }],
  gaps: [{ say: { missing: [], wrong: [] } }],
  judge: [{ run: 'mkdir -p ultra-judge/hidden; echo "grep -qx hello hello.txt" > ultra-judge/hidden/a.sh', say: { checks: [{ id: 'a', criterion: 'C1', command: 'sh ultra-judge/hidden/a.sh', hidden: true }] } }],
  mistrust: [{ say: { problems: [] } }],
  work: [{ run: 'echo hello > hello.txt', say: { done: ['hello'], surprises: ['the project has no tests'] } }],
  diff: [{ say: CHECKED }],
  behaviour: [{ say: CHECKED }],
  request: [{ say: CHECKED }],
  narrator: [{ say: 'Everything is proven.' }],
};

let [root, project, notes] = ['', '', ''];
const git = (...args: string[]): string => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ultra-cli-'));
  [project, notes] = [path.join(root, 'project'), path.join(root, 'notes')];
  const [data, bin] = [path.join(root, 'data'), path.join(root, 'bin')];
  for (const dir of [project, notes, data, bin]) mkdirSync(dir);
  writeFileSync(path.join(data, 'config.yaml'), `defaultModel: custom_provider:free/one
custom_provider:
  free:
    name: Free
    api: openai-completions
    options:
      baseURL: http://127.0.0.1:9/v1
      apiKey: not-a-key
    models:
      one:
        name: One
  far:
    name: Far
    api: openai-completions
    options:
      baseURL: https://models.invalid/v1
      apiKey: not-a-key
    models:
      gift:free:
        name: Gift
      mystery:
        name: Mystery
      priced:
        name: Priced
        cost:
          input: 1
          output: 4
          context_over_200k:
            input: 2
            output: 6
`);
  writeFileSync(path.join(root, 'play.json'), JSON.stringify(PLAY));
  // What the commands start in the background instead of the built program.
  writeFileSync(path.join(bin, 'supervisor.mts'), `import { supervise } from '${repo}packages/ultra/src/node/index.ts';
const [, , , , project = '', runId = ''] = process.argv;
await supervise({ project, runId, host: [process.execPath, '${repo}packages/ultra/test/node/fixtures/fake-agent.mjs', '${root}/play.json', '${notes}'] });
`);
  writeFileSync(path.join(bin, 'alran'), `#!/bin/sh\nTSX_TSCONFIG_PATH='${repo}tsconfig.standalone.json' exec '${repo}node_modules/.bin/tsx' '${bin}/supervisor.mts' "$@"\n`);
  chmodSync(path.join(bin, 'alran'), 0o755);
  vi.stubEnv('ALRAN_DATA_DIR', data);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(project, 'a.txt'), 'a\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'start');
});

afterAll(async () => {
  await until(() => !runsOf(project).some(isDriven));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function ultra(...args: string[]): Promise<{ readonly out: string; readonly code: number }> {
  let [out, code] = ['', 0];
  const program = new Command().exitOverride();
  registerUltraCommand(program, { cwd: project, write: (text) => { out += text; }, exit: (given) => { code = given; }, interactive: false, columns: () => 80 });
  await program.parseAsync(normalizeUltraArgv(['node', 'alran', 'ultra', ...args]), { from: 'node' });
  return { out, code };
}

const until = async (what: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 400 && !what(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(what()).toBe(true);
};

describe('alran ultra', () => {
  it('goes from a goal to a result that can be looked at, asked about, verified and extended', async () => {
    expect((await ultra('status')).out).toContain('There is no run in this project yet');
    const run = await ultra('Make hello.txt that says hello', '--budget', '3', '--deadline', '2h');
    expect(run.out).toMatch(/works in the background[\s\S]*C1 hello\.txt contains hello[\s\S]*Decided: Which language\? English[\s\S]*SUCCEEDED[\s\S]*Report: /u);
    expect(run.code).toBe(0);
    const { runId } = findRun(project);
    const { engine } = readRun({ project, runId })!;
    expect(engine.limits.usd).toBe(3);
    expect(Math.abs(engine.limits.deadline! - engine.createdAt - 7_200_000)).toBeLessThan(5_000);

    const status = (await ultra('status')).out;
    expect(status).toMatch(/^Ultra {2}hello .*1 of 1 proven {4}\$0\.\d\d of \$3 {4}0m\n/u);
    expect(status).toContain(`You    Look at the branch ultra/${runId}`);
    for (const line of status.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
    expect((await ultra('status', '--screen-reader')).out).toContain('Ultra run hello, succeeded. 1 of 1 criteria are proven.');
    expect(JSON.parse((await ultra('status', runId, '--json')).out)).toMatchObject([{ runId, proven: 1, status: 'succeeded' }]);

    expect((await ultra('ask', 'Is it done?')).out).toBe('Everything is proven.\n');
    const verified = await ultra('verify');
    expect(verified).toMatchObject({ code: 0, out: expect.stringMatching(/holds +C1 +sh ultra-judge[\s\S]*All 1 proofs hold/u) });
    expect((await ultra('report')).out).toContain('the project has no tests');

    expect(await ultra('resume')).toMatchObject({ code: 1, out: expect.stringContaining('has succeeded') });
    expect((await ultra('steer', 'It should be friendly')).out).toContain('The run goes on with it');
    await until(() => readRun({ project, runId })!.state.words.length === 1 && readRun({ project, runId })!.engine.finished !== undefined);
    // Nothing of all that has touched what the user works on.
    expect(git('status', '--porcelain')).toBe('');
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  }, 120_000);

  it('plans without building, and builds the plan on request', async () => {
    const plan = await ultra('plan', 'Make hello.txt that says hello');
    expect(plan).toMatchObject({ code: 0, out: expect.stringMatching(/The plan has 1 part:[\s\S]*Nothing has been built yet[\s\S]*alran ultra resume/u) });
    const { runId } = findRun(project);
    expect(git('branch', '--list', `ultra/${runId}`)).toBe('');
    expect((await ultra('resume', runId, '--budget', '7')).out).toContain('goes on');
    expect((await ultra('watch', runId)).out).toContain('SUCCEEDED');
    expect(readRun({ project, runId })!.engine.limits.usd).toBe(7);
    expect(git('show', `ultra/${runId}:hello.txt`)).toBe('hello');
  }, 120_000);

  it('answers mistakes with a sentence that helps, and starts nothing', async () => {
    const runs = (): readonly string[] => runsOf(project).map(({ runId }) => runId);
    const before = runs();
    for (const [args, text] of [
      [['x', '--budget', 'much'], 'an amount in dollars'],
      [['x', '--deadline', 'soon'], '90m, 24h or 2d'],
      [['x', '--workers', '0'], '"auto" or a whole number'],
      [['x', '--strategy', 'magic'], 'Known are: build, migrate'],
      [['x', '--worker', 'free/two'], 'for example: free/one'],
      [['status', 'nope'], 'There is no run "nope"'],
    ] as const) expect(await ultra(...args)).toMatchObject({ code: 1, out: expect.stringContaining(text) });
    expect(runs()).toEqual(before);
    expect((await ultra('strategies')).out).toMatch(/^audit .*changes only audit/mu);
  }, 60_000);

  it('knows what a model costs, or says that nobody does', () => {
    expect(priceOf({ endpoint: 'far', model: 'priced' })).toEqual({ input: 2, output: 6 });
    for (const [endpoint, model] of [['far', 'gift:free'], ['free', 'one']] as const) expect(priceOf({ endpoint, model })).toEqual({ input: 0, output: 0 });
    expect(priceOf({ endpoint: 'far', model: 'mystery' })).toBeUndefined();
    expect(priceNote({ worker: 'far/priced,far/gift:free' })).toBeUndefined();
    expect(priceNote({ reviewer: 'far/mystery,far/mystery' })).toMatch(/^No price is known for far\/mystery\. .*\$5 per million tokens in and \$25 out/u);
  });

  it('ends quietly when its reader has seen enough', async () => {
    const script = path.join(root, 'strategies.mts');
    writeFileSync(script, `import { Command } from '${import.meta.resolve('commander')}';
import { registerUltraCommand } from '${repo}packages/tui/src/cli/ultra-command.ts';
const program = new Command();
registerUltraCommand(program);
await new Promise((resolve) => process.stdin.once('end', resolve).resume());
await program.parseAsync(['node', 'alran', 'ultra', 'strategies']);
await new Promise((resolve) => setTimeout(resolve, 60_000));
`);
    const child = spawn(path.join(repo, 'node_modules/.bin/tsx'), [script], { cwd: project, env: { ...process.env, TSX_TSCONFIG_PATH: path.join(repo, 'tsconfig.standalone.json') } });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
    // The reader is gone before the first line is written.
    child.stdout.destroy();
    child.stdin.end();
    const code = await new Promise((resolve) => { child.once('close', resolve); });
    expect({ code, errors }).toEqual({ code: 0, errors: '' });
  });

  it('understands the bare form, also with options in front', () => {
    const rewrite = (...args: string[]): string[] => normalizeUltraArgv(['node', 'alran', ...args]).slice(2);
    expect(rewrite('ultra', 'Do it')).toEqual(['ultra', 'run', 'Do it']);
    expect(rewrite('ultra', '--budget', '5', 'Do it')).toEqual(['ultra', 'run', '--budget', '5', 'Do it']);
    for (const same of [['ultra'], ['ultra', '--help'], ['ultra', 'status'], ['exec', 'ultra', 'x']]) expect(rewrite(...same)).toEqual(same);
    expect(parseBudget('$5')).toBe(5);
    expect(parseDeadline('90m', 0)).toBe(5_400_000);
    expect(modelRefs('custom_provider:free/one, free/one')).toEqual([{ endpoint: 'free', model: 'one' }, { endpoint: 'free', model: 'one' }]);
  });
});

describe('/ultra', () => {
  it('starts a run, asks its question, shows the board and lets go of it', async () => {
    const said: string[] = [];
    let panel: Component | undefined;
    const flow = new UltraFlow({
      workspaceDir: project,
      appendNotice: (text) => void said.push(text),
      showPanel: (shown) => { panel = shown; },
      closePanel: () => { panel = undefined; return true; },
      requestRender: () => {},
    });
    await flow.show('Make hello.txt that says hello');
    expect(said.at(-1)).toMatch(/works in the background, for at most \$5/u);
    const screen = (): string => (panel?.render(80) ?? []).join('\n');
    await until(() => screen().includes('Which language?'));
    for (const key of ['G', 'x', '\u007F', 'erman', '\r']) panel!.handleInput!(key);
    await until(() => /1 of 1 proven/u.test(screen()));
    const run = findRun(project);
    await until(() => readRun(run)!.engine.finished !== undefined);
    expect(readRun(run)!.state.contract).toMatchObject({ contract: { decisions: [expect.objectContaining({ question: 'Which language?', value: 'German', source: 'user' })] } });
    panel!.handleInput!('\u001B');
    expect(panel).toBeUndefined();
    await flow.show('report');
    expect(said.at(-1)).toContain('# Ultra: hello');
    await flow.show('pause');
    expect(said.at(-1)).toContain('is over already');
    await flow.show('help');
    expect(said.at(-1)).toContain('/ultra <goal>');
    flow.stop();
  }, 120_000);

  it('says so when the process of a run cannot live, instead of waiting for ever', async () => {
    vi.stubEnv('PATH', process.env.PATH!.replace(`${path.join(root, 'bin')}:`, `${path.join(root, 'broken')}:`));
    mkdirSync(path.join(root, 'broken'));
    writeFileSync(path.join(root, 'broken', 'alran'), '#!/bin/sh\necho no luck\nexit 1\n', { mode: 0o755 });
    const run = await startRun(project, { goal: 'Never', ask: false });
    const keep = keeper(run, 0);
    await keep();
    await keep();
    await expect(keep()).rejects.toThrow(/ends every time it is started[\s\S]*supervisor\.log/u);
    vi.stubEnv('PATH', process.env.PATH!.replace(`${path.join(root, 'broken')}:`, `${path.join(root, 'bin')}:`));
    // With a program that works again it goes on by itself.
    await keeper(run, 0)();
    await until(() => readRun(run)?.engine.finished !== undefined);
  }, 120_000);

  it('is the same run as on the command line', async () => {
    const run = await startRun(project, { goal: 'Make hello.txt that says hello', ask: false });
    await until(() => readRun(run)?.engine.finished !== undefined);
    // The last thing a run does, after its end is in the log.
    await until(() => !isDriven(run));
    expect(existsSync(path.join(project, '.alran', 'ultra', run.runId, 'report.md'))).toBe(true);
    expect(readFileSync(path.join(process.env.ALRAN_DATA_DIR!, 'ultra', 'history.jsonl'), 'utf8')).toContain(run.runId);
  }, 120_000);
});
