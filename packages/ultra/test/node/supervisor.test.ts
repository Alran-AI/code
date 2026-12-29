import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { replay } from '../../src/engine/index.js';
import { createRun, pause, readLog, pastRuns, runDir, RunIndex, send, supervise, verify, type NetworkProbeResult } from '../../src/node/index.js';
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

async function lab(options: { network?: boolean } = {}) {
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
    setup: {
      governor: { endpoints: [], roles: { default: [{ endpoint: 'e', model: 'one' }, { endpoint: 'e', model: 'two' }] }, agents: 2, checks: 1, reserve: 0.25 },
      ...(options.network ? { network: true } : {}),
    },
    request: {
      goal: 'Make hello.txt that says hello',
      gates: [],
      ask: false,
      estimates: { work: estimate, look: estimate },
      allowRedBaseline: false,
      worker: [{ endpoint: 'e', model: 'one' }],
    },
  });
  const host = [process.execPath, AGENT, path.join(state, 'play.json'), notes];
  const drive = (signal?: AbortSignal, networkProbe?: (signal?: AbortSignal) => Promise<NetworkProbeResult>) =>
    supervise({ ...run, home, host, ...(signal ? { signal } : {}), ...(networkProbe ? { networkProbe } : {}) });
  return { project, home, run, paths: runDir(run.project, run.runId), drive, notes };
}

/** A probe that says the sandbox cannot reach the network, the way a sealed one looks. */
const sealed: NetworkProbeResult = {
  ok: false,
  dns: false,
  tcp: false,
  isolation: 'bwrap',
  host: 'github.com',
  port: 443,
  error: 'the name github.com did not resolve (ENOTFOUND)',
};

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
    expect(pastRuns(home)).toMatchObject([
      { runId: run.runId, status: 'succeeded', criteria: 1, proven: 1, worker: 'e/one' },
    ]);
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

  it('stops at the start when the run asked for --network and the sandbox cannot reach it', async () => {
    const { project, home, run, paths, drive, notes } = await lab({ network: true });
    const end = await drive(undefined, async () => sealed);
    expect(end).toMatchObject({ status: 'blocked' });
    expect(end!.reason).toContain('the worker sandbox cannot reach the network');
    expect(end!.reason).toContain('the name github.com did not resolve');
    expect(end!.reason).toContain('without --network');
    // Nothing was built and nothing was spent: no agent was ever called.
    expect(readdirSync(notes)).toHaveLength(0);
    const events = readLog(paths.events);
    expect(events.filter((event) => event.type === 'run.finished')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'run.finished', status: 'blocked' });
    expect(tellEnd(replay(runPolicy, events).policy!, events).join('\n')).toContain('BLOCKED');
    expect(readFileSync(paths.report, 'utf8')).toContain('**blocked**');
    expect(new RunIndex(home).list()).toEqual([]);
    // The project is untouched: no branch, no workspace, no change.
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(project, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(existsSync(path.join(home, 'workspaces', run.runId))).toBe(false);
  }, 30_000);

  it('does not probe a run that did not ask for --network', async () => {
    const { drive, notes } = await lab();
    let asked = 0;
    const gone = new AbortController();
    const first = drive(gone.signal, async () => {
      asked += 1;
      return sealed;
    });
    for (let tries = 0; tries < 200 && readdirSync(notes).length === 0; tries += 1) await pause(50);
    expect(readdirSync(notes).length > 0).toBe(true);
    gone.abort();
    expect(await first).toMatchObject({ status: 'interrupted' });
    expect(asked).toBe(0);
  }, 60_000);

  it('goes on when the sandbox has the network it asked for', async () => {
    const { drive, notes } = await lab({ network: true });
    let asked = 0;
    const gone = new AbortController();
    const first = drive(gone.signal, async () => {
      asked += 1;
      return { ok: true, dns: true, tcp: true, isolation: 'bwrap', host: 'github.com', port: 443 } satisfies NetworkProbeResult;
    });
    for (let tries = 0; tries < 200 && readdirSync(notes).length === 0; tries += 1) await pause(50);
    expect(readdirSync(notes).length > 0).toBe(true);
    gone.abort();
    expect(await first).toMatchObject({ status: 'interrupted' });
    expect(asked).toBe(1);
  }, 60_000);

  it('rechecks network before reopening a blocked run', async () => {
    const { drive, paths } = await lab({ network: true });
    expect(await drive(undefined, async () => sealed)).toMatchObject({ status: 'blocked' });
    send(paths.inbox, { kind: 'steer', body: 'Continue after the network is available.' });

    const stop = new AbortController();
    let asked = 0;
    const timeout = setTimeout(() => stop.abort(), 1_000);
    const restarted = await drive(stop.signal, async () => {
      asked += 1;
      stop.abort();
      return { ok: true, dns: true, tcp: true, isolation: 'bwrap', host: 'github.com', port: 443 };
    });
    clearTimeout(timeout);

    expect(restarted).toMatchObject({ status: 'interrupted' });
    expect(asked).toBe(1);
  }, 30_000);

  it('does not probe a run that already ended', async () => {
    const { drive, paths, notes } = await lab({ network: true });
    let asked = 0;
    const probe = async (): Promise<NetworkProbeResult> => {
      asked += 1;
      return sealed;
    };
    expect(await drive(undefined, probe)).toMatchObject({ status: 'blocked' });
    expect(await drive(undefined, probe)).toMatchObject({ status: 'blocked' });
    expect(asked).toBe(1);
    expect(readLog(paths.events).filter((event) => event.type === 'run.finished')).toHaveLength(1);
    expect(readdirSync(notes)).toHaveLength(0);
  }, 30_000);
});
