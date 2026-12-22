import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { EffectContext, EffectReport } from '../../src/engine/index.js';
import { Git, isolation, leafExecutors, Processes, Worktrees } from '../../src/node/index.js';
import type { CheckReport, WorkInput, WorkReport } from '../../src/policy/index.js';
import { git, repository, tempDir } from './helpers.js';

const AGENT = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

function lab(play: object) {
  const project = repository({ 'a.txt': 'a\n' });
  const [state, root] = [tempDir(), tempDir()];
  const notes = path.join(state, 'notes');
  const judges = path.join(state, 'judges');
  mkdirSync(notes);
  mkdirSync(path.join(judges, 'v1', 'hidden'), { recursive: true });
  writeFileSync(path.join(judges, 'v1', 'hidden', 'secret.txt'), 'the answer');
  writeFileSync(path.join(state, 'play.json'), JSON.stringify(play));
  // A new set of executors is what a new supervisor would have.
  const supervisor = () => {
    const workspaces = new Worktrees({ repository: project, root, processes: new Processes(path.join(state, 'effects')) });
    return { workspaces, ...leafExecutors({ workspaces, git: new Git(project), host: [process.execPath, AGENT, path.join(state, 'play.json'), notes], judges }) };
  };
  const effects = path.join(state, 'effects');
  mkdirSync(effects);
  return { project, base: git(project, 'rev-parse', 'HEAD'), effects, supervisor };
}

const context = (key: string, input: unknown, run = 1): EffectContext => ({
  key,
  run,
  input,
  model: { role: 'worker', model: 'm', endpoint: 'e' },
  signal: new AbortController().signal,
});
const valueOf = <T>(report: EffectReport | { lost: true }): T => {
  if (!('outcome' in report) || report.outcome.status !== 'ok') throw new Error(JSON.stringify(report));
  return report.outcome.value as T;
};

describe.concurrent('the executors of a leaf', () => {
  const work = (base: string, more: Partial<WorkInput> = {}): WorkInput => ({
    workspace: 'w', continue: false, ref: base, base, system: 's', prompt: 'p', rules: { scope: ['**'], forbidden: [] }, ...more,
  });

  it('finds the work of an agent whose supervisor died, without paying twice', async () => {
    const { base, effects, supervisor } = lab({ work: [{ run: 'sleep 1; echo b > b.txt' }, { run: 'echo twice > twice.txt' }] });
    const first = supervisor().work.start(context('x', work(base)));
    const started = () => readdirSync(effects, { recursive: true }).some((name) => path.basename(String(name)) === 'pid');
    while (!started()) await new Promise((resolve) => setTimeout(resolve, 20));
    const found = valueOf<WorkReport>(await supervisor().work.recover!(context('x', work(base))));
    expect(found.files).toEqual(['b.txt']);
    expect(valueOf<WorkReport>(await first).files).toEqual(['b.txt']);
    expect(await supervisor().work.recover!(context('never-started', work(base, { workspace: 'none' })))).toEqual({ lost: true });
  }, 20_000);

  it('lets an agent see the history of its workspace, but not the settings of the repository', async () => {
    const { base, supervisor } = lab({});
    const { check } = supervisor();
    const commands = [
      { id: 'log', command: 'git log --oneline && git diff --quiet HEAD && git status --short', expect: 'start' },
      { id: 'config', command: 'cat "$(git rev-parse --git-common-dir)/config"', expect: 'repositoryformatversion' },
    ];
    const { results } = valueOf<CheckReport>(await check.start(context('c', { commit: base, commands })));
    expect(results[0]).toMatchObject({ ok: true, reason: 'passed' });
    if (isolation() === 'bwrap') expect(results[1]).toMatchObject({ ok: false });
  }, 20_000);

  it('goes on with half-done work after a rate limit, and starts clean otherwise', async () => {
    const { base, supervisor } = lab({ work: [{ run: 'echo 1 > one.txt' }, { run: 'echo 2 > two.txt' }, { run: 'echo 3 > three.txt' }] });
    const { work: worker } = supervisor();
    await worker.start(context('x', work(base)));
    expect(valueOf<WorkReport>(await worker.start(context('x', work(base), 2))).files).toEqual(['one.txt', 'two.txt']);
    expect(valueOf<WorkReport>(await worker.start(context('y', work(base)))).files).toEqual(['three.txt']);
  }, 20_000);

  it.runIf(isolation() === 'bwrap')('lends the installed dependencies, and forgets what is written there', async () => {
    const { project, base: start, supervisor } = lab({ work: [{ run: 'echo x > out.txt; echo broken > node_modules/index.js' }] });
    mkdirSync(path.join(project, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(path.join(project, 'node_modules', 'dep'));
    writeFileSync(path.join(project, 'node_modules', 'dep', 'index.js'), 'module.exports = 42');
    writeFileSync(path.join(project, 'node_modules', '.bin', 'tool'), '#!/bin/sh\nnode -p "require(\'dep\')"', { mode: 0o755 });
    writeFileSync(path.join(project, '.gitignore'), 'node_modules/\n');
    git(project, 'add', '.gitignore');
    git(project, 'commit', '--quiet', '-m', 'ignore');
    const base = git(project, 'rev-parse', 'HEAD');
    expect(base).not.toBe(start);
    const { check, work: worker } = supervisor();
    const command = 'touch node_modules/.cache && node_modules/.bin/tool';
    const { results } = valueOf<CheckReport>(await check.start(context('c', { commit: base, commands: [{ id: 'tool', command, expect: '^42' }] })));
    expect(results).toMatchObject([{ id: 'tool', ok: true }]);
    expect(existsSync(path.join(project, 'node_modules', '.cache'))).toBe(false);
    // The agent of this test is not boxed, so this shows only that dependencies never become part of the work.
    expect(valueOf<WorkReport>(await worker.start(context('x', work(base)))).files).toEqual(['out.txt']);
  }, 20_000);

  it('checks a clean copy with the hidden files, a time limit, and no way out', async () => {
    const { base, supervisor } = lab({});
    const { check, workspaces } = supervisor();
    const commands = [
      { id: 'judge', command: 'cat ultra-judge/hidden/secret.txt', expect: '^the answer' },
      { id: 'pattern', command: 'echo no', expect: 'yes' },
      { id: 'line', command: 'echo first; echo 42', expect: '^42$' },
      { id: 'slow', command: 'sleep 30', timeoutMs: 400 },
      { id: 'net', command: 'timeout 2 bash -c "</dev/tcp/1.1.1.1/53"' },
    ];
    const quotes = [{ id: 'q1', file: 'a.txt', quote: ' a ' }, { id: 'q2', file: '../../../etc/passwd', quote: 'root' }];
    const { results } = valueOf<CheckReport>(await check.start(context('c', { commit: base, commands, quotes, judge: 'v1' })));
    const ok = Object.fromEntries(results.map((result) => [result.id, result.ok]));
    expect(ok).toMatchObject({ judge: true, pattern: false, line: true, slow: false, q1: true, q2: false });
    if (isolation() === 'bwrap') expect(ok.net).toBe(false);
    expect(results.find(({ id }) => id === 'slow')?.reason).toMatch(/no result after/u);
    expect(await workspaces.open('copy/c')).toBeUndefined();
    // Without the judge, the hidden files are not there.
    const plain = await check.start(context('d', { commit: base, commands: [commands[0]] }));
    expect(valueOf<CheckReport>(plain).results[0]?.ok).toBe(false);
  }, 20_000);
});
