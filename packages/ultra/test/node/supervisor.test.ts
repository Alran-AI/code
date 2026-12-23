import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { replay } from '../../src/engine/index.js';
import { createRun, pause, readLog, pastRuns, runDir, RunIndex, supervise, verify } from '../../src/node/index.js';
import { runPolicy, tell, tellContract, tellEnd } from '../../src/policy/index.js';
import { git, repository, tempDir } from './helpers.js';

const AGENT = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));

const CHECKED = { checked: [{ criterion: 'C1', evidence: 'read the file and it says hello' }], findings: [] };
const PLAY = {
  contract: [{ say: { title: 'hello', criteria: [{ text: 'hello.txt contains hello', priority: 'must', proof: 'machine' }], interfaces: ['hello.txt'] } }],
  gaps: [{ say: { missing: [], wrong: [] } }],
  judge: [{ run: 'mkdir -p ultra-judge/hidden; echo "grep -qx hello hello.txt" > ultra-judge/hidden/a.sh', say: { checks: [{ id: 'a', criterion: 'C1', command: 'sh ultra-judge/hidden/a.sh', hidden: true }] } }],
  mistrust: [{ say: { problems: [] } }],
  work: [{ run: 'sleep 1.5; echo hello > hello.txt', say: { done: ['hello'] } }],
  diff: [{ say: CHECKED }],
  behaviour: [{ say: CHECKED }],
  request: [{ say: CHECKED }],
};

async function lab() {
  const project = repository({ 'a.txt': 'a\n' });
  const [state, home] = [tempDir(), tempDir()];
  const notes = path.join(state, 'notes');
  mkdirSync(notes);
  writeFileSync(path.join(state, 'play.json'), JSON.stringify(PLAY));
  const estimate = { usd: 0.1, tokens: 1_000, requests: 10 };
  const run = await createRun({
    project,
    home,
    limits: { usd: 10, tokens: null, requests: null, deadline: null },
    setup: { governor: { endpoints: [], roles: { default: [{ endpoint: 'e', model: 'one' }, { endpoint: 'e', model: 'two' }] }, agents: 2, checks: 1, reserve: 0.25 } },
    request: { goal: 'Make hello.txt that says hello', gates: [], ask: false, estimates: { work: estimate, look: estimate } },
  });
  const host = [process.execPath, AGENT, path.join(state, 'play.json'), notes];
  return { project, home, run, paths: runDir(run.project, run.runId), drive: (signal?: AbortSignal) => supervise({ ...run, home, host, ...(signal ? { signal } : {}) }), notes };
}

describe.concurrent('a supervised run', () => {
  it('goes on where the last supervisor left, hands over a branch and cleans up', async () => {
    const { project, home, run, paths, drive, notes } = await lab();
    const gone = new AbortController();
    const first = drive(gone.signal);
    // The second one finds the seat taken.
    await pause(300);
    expect(await drive()).toBeUndefined();
    for (let tries = 0; tries < 200 && !readdirSync(notes).some((name) => name.startsWith('work')); tries += 1) await pause(50);
    gone.abort();
    expect(await first).toMatchObject({ status: 'interrupted' });
    expect(new RunIndex(home).list()).toEqual([run]);

    expect(await drive()).toMatchObject({ status: 'succeeded' });
    expect(readdirSync(notes).filter((name) => name.startsWith('work'))).toHaveLength(1);
    expect(git(project, 'show', `ultra/${run.runId}:hello.txt`).trim()).toBe('hello');
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(project, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(existsSync(path.join(home, 'workspaces', run.runId))).toBe(false);
    expect(new RunIndex(home).list()).toEqual([]);

    const events = readLog(paths.events);
    const state = replay(runPolicy, events).policy!;
    const lines = [...events.flatMap(tell), ...tellContract(state), ...tellEnd(state, events)];
    expect(lines.join('\n')).toMatch(/they have to fail now[\s\S]*building, attempt 1[\s\S]*SUCCEEDED[\s\S]*C1 proven by a check[\s\S]*Result: branch ultra\//u);
    expect(readFileSync(path.join(project, '.alran', 'ultra', '.gitignore'), 'utf8')).toBe('*\n');
    expect(readFileSync(paths.report, 'utf8')).toContain(`git merge ultra/${run.runId}`);
    expect(pastRuns(home)).toMatchObject([{ runId: run.runId, status: 'succeeded', criteria: 1, proven: 1 }]);
  }, 60_000);

  it('can be proven again on a clean copy, without a model and without trust in the log', async () => {
    const { project, run, paths, drive, notes } = await lab();
    expect(await verify(run)).toBeUndefined();
    expect(await drive()).toMatchObject({ status: 'succeeded' });
    const agents = readdirSync(notes).length;
    writeFileSync(path.join(project, 'hello.txt'), 'not committed, so it does not count\n');
    const again = await verify(run);
    expect(again!.commit).toBe(git(project, 'rev-parse', `ultra/${run.runId}`).trim());
    expect(again!.proofs).toMatchObject([{ criterion: 'C1', ok: true }]);
    expect(readdirSync(notes)).toHaveLength(agents);
    expect(git(project, 'worktree', 'list').split('\n')).toHaveLength(1);
    // What the checks say today counts, not what they said during the run.
    const [version = ''] = readdirSync(path.join(paths.root, 'judges')).sort().reverse();
    writeFileSync(path.join(paths.root, 'judges', version, 'hidden', 'a.sh'), 'grep -qx goodbye hello.txt\n');
    expect((await verify(run))!.proofs).toMatchObject([{ ok: false }]);
  }, 60_000);
});
