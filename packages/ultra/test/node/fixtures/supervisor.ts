/**
 * A complete supervisor with real files, processes and git, and shell commands
 * in place of agents. The tests kill it with SIGKILL.
 *
 * Usage: supervisor.ts <project> <runId> <workspaces>
 */

import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Engine, type Action, type CommandSpec, type Policy } from '../../../src/engine/index.js';
import {
  acquireLease,
  FileInbox,
  FileLog,
  Integrator,
  pause,
  Processes,
  runDir,
  SystemWaker,
  Worktrees,
} from '../../../src/node/index.js';

const [project = '', runId = '', workspaces = ''] = process.argv.slice(2);
const paths = runDir(project, runId);
let release = acquireLease(paths.lease);
// A predecessor killed while it took the lease blocks it for ten seconds.
for (let tries = 0; !release && tries < 150; tries += 1) {
  await pause(100);
  release = acquireLease(paths.lease);
}
if (!release) process.exit(9);

const REF = `refs/alran-ultra/${runId}/integration`;
const trees = new Worktrees({
  repository: project,
  root: workspaces,
  processes: new Processes(paths.effects),
});
const integrator = new Integrator(project);

interface State {
  readonly leaves: readonly string[];
  readonly commits: Readonly<Record<string, string>>;
  readonly merged: readonly string[];
}

const policy: Policy<State> = {
  initial: { leaves: [], commits: {}, merged: [] },
  reduce(state, event) {
    if (event.type === 'created') return { ...state, leaves: event.input as string[] };
    if (event.type !== 'settled' || event.outcome.status !== 'ok') return state;
    const id = event.action.key.split(':')[1]!;
    return event.action.kind === 'work'
      ? { ...state, commits: { ...state.commits, [id]: event.outcome.value as string } }
      : { ...state, merged: [...state.merged, id] };
  },
  decide(state) {
    if (state.merged.length === state.leaves.length) {
      return { actions: [], finish: { status: 'succeeded', reason: 'merged' } };
    }
    return {
      actions: state.leaves.map((id): Action => {
        const commit = state.commits[id];
        return commit
          ? { key: `merge:${id}`, kind: 'merge', input: commit }
          : { key: `work:${id}`, kind: 'work', input: id, slot: 'agent' };
      }),
    };
  },
};

function command(key: string, run: number, id: string, signal: AbortSignal): CommandSpec {
  const calls = path.join(project, '..', 'calls');
  return {
    name: `${key}.${String(run)}`,
    argv: ['/bin/sh', '-c', `echo ${id} >> "${calls}"; sleep 0.3; echo "made by ${id}" > ${id}.txt`],
    env: { PATH: process.env.PATH },
    timeoutMs: 20_000,
    signal,
  };
}

const engine = new Engine({
  log: new FileLog(paths.events),
  policy,
  clock: { now: () => Date.now() },
  waker: new SystemWaker({ cwd: project }),
  inbox: new FileInbox(paths.inbox),
  probe: { probe: () => Promise.resolve(true) },
  governor: { endpoints: [], roles: {}, agents: 2, checks: 1, reserve: 0.25 },
  pid: process.pid,
  executors: {
    work: {
      async start({ key, run, input, signal }) {
        const id = String(input);
        const workspace = await trees.create({ id, ref: 'HEAD' });
        const { code } = await trees.run(workspace, command(key, run, id, signal));
        if (code !== 0) return { outcome: { status: 'failed', error: `exit ${String(code)}` } };
        const { commit } = await trees.snapshot(workspace, id);
        return { outcome: { status: 'ok', value: commit } };
      },
      async recover({ key, run, input, signal }) {
        const id = String(input);
        const result = await trees.reattach(command(key, run, id, signal));
        if (result?.code !== 0) return { lost: true };
        const workspace = await trees.open(id);
        if (!workspace) return { lost: true };
        const { commit } = await trees.snapshot(workspace, id);
        return { outcome: { status: 'ok', value: commit } };
      },
    },
    merge: {
      async start({ key, input }) {
        const value = await integrator.merge({ ref: REF, commit: String(input), key, message: key });
        if (value.status !== 'merged') return { outcome: { status: 'failed', error: value.status } };
        return { outcome: { status: 'ok', value } };
      },
      async recover({ key }) {
        const value = await integrator.find(REF, key);
        return value ? { outcome: { status: 'ok', value } } : { lost: true };
      },
    },
  },
});

const end = await engine.run();
appendFileSync(paths.supervisorLog, `${end.status}\n`);
release();
process.exit(0);
