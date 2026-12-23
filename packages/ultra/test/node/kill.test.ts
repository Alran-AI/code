import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { foldAll } from '../../src/engine/index.js';
import { FileLog, holderOf, pause, readLog, runDir } from '../../src/node/index.js';
import { git, repository, tempDir } from './helpers.js';

const SUPERVISOR = fileURLToPath(new URL('./fixtures/supervisor.ts', import.meta.url));
const TSCONFIG = fileURLToPath(new URL('../../../../tsconfig.standalone.json', import.meta.url));
const LEAVES = ['a', 'b', 'c', 'd'];

async function run(killAfterMs: readonly number[]) {
  const project = repository();
  const paths = runDir(project, 'r1');
  const log = new FileLog(paths.events);
  log.append(
    {
      type: 'run.created',
      runId: 'r1',
      limits: { usd: null, tokens: null, requests: null, deadline: null },
      input: LEAVES,
    },
    Date.now(),
  );
  log.close();
  git(project, 'update-ref', 'refs/alran-ultra/r1/integration', 'HEAD');
  const workspaces = path.join(tempDir(), 'ws');
  let kills = 0;
  for (const limit of [...killAfterMs, 60_000]) {
    const child = spawn(process.execPath, ['--import', 'tsx', SUPERVISOR, project, 'r1', workspaces], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, TSX_TSCONFIG_PATH: TSCONFIG },
    });
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // Counted from the moment it drives the run, not from the start of node.
    while (holderOf(paths.lease)?.pid !== child.pid && child.exitCode === null) await pause(5);
    const timer = setTimeout(() => {
      kills += child.kill('SIGKILL') ? 1 : 0;
    }, limit);
    await gone;
    clearTimeout(timer);
    if (foldAll(readLog(paths.events)).finished) break;
  }
  return {
    kills,
    status: foldAll(readLog(paths.events)).finished?.status,
    files: git(project, 'ls-tree', '--name-only', 'refs/alran-ultra/r1/integration').split('\n'),
    merges: Number(git(project, 'rev-list', '--merges', '--count', 'refs/alran-ultra/r1/integration')),
    calls: readFileSync(path.join(project, '..', 'calls'), 'utf8').trim().split('\n').sort(),
    clean: git(project, 'status', '--porcelain', '--untracked-files=no'),
  };
}

describe('a real supervisor, killed with SIGKILL', () => {
  const expected = {
    status: 'succeeded',
    files: ['README.md', ...LEAVES.map((leaf) => `${leaf}.txt`)],
    merges: 4,
    clean: '',
  };

  it('ends like an undisturbed one', async () => {
    const [calm, ...killed] = await Promise.all([
      run([]),
      run([60, 200, 350]),
      run([420, 90, 500]),
    ]);
    expect(calm).toMatchObject({ ...expected, kills: 0, calls: LEAVES });
    for (const result of killed) {
      expect(result).toMatchObject(expected);
      expect(result.kills).toBeGreaterThan(0);
      // A worker that was running when its supervisor died is not started again,
      // except when the kill hit the moment before it wrote its pid.
      expect(result.calls.length).toBeLessThanOrEqual(LEAVES.length + result.kills);
    }
  }, 90_000);
});
