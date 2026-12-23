/**
 * Shows that a run survives the death of its supervisor. No model is called.
 *
 *   npx tsx --tsconfig tsconfig.standalone.json packages/ultra/test/node/fixtures/crash-demo.ts
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldAll } from '../../../src/engine/index.js';
import { FileLog, holderOf, pause, readLog, runDir } from '../../../src/node/index.js';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'alran-ultra-demo-')));
const project = path.join(root, 'project');
const paths = runDir(project, 'demo');
const LEAVES = ['a', 'b', 'c', 'd', 'e', 'f'];
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', ...args], { cwd: project, encoding: 'utf8' });

mkdirSync(project);
git('init', '--quiet');
git('commit', '--quiet', '--allow-empty', '-m', 'start');
git('update-ref', 'refs/alran-ultra/demo/integration', 'HEAD');
const log = new FileLog(paths.events);
const limits = { usd: null, tokens: null, requests: null, deadline: null };
log.append({ type: 'run.created', runId: 'demo', limits, input: LEAVES }, Date.now());
log.close();

try {
  for (let attempt = 1; !foldAll(readLog(paths.events)).finished; attempt += 1) {
    const supervisor = fileURLToPath(new URL('./supervisor.ts', import.meta.url));
    const child = spawn(process.execPath, [...process.execArgv, supervisor, project, 'demo', path.join(root, 'ws')], {
      stdio: 'inherit',
    });
    const gone = new Promise((resolve) => child.once('exit', resolve));
    while (holderOf(paths.lease)?.pid !== child.pid && child.exitCode === null) await pause(5);
    console.log(`Supervisor ${String(attempt)} takes over`);
    const timer = setTimeout(() => {
      if (attempt <= 3 && child.kill('SIGKILL')) console.log('  ... killed with SIGKILL');
    }, 250 + attempt * 100);
    await gone;
    clearTimeout(timer);
  }
  const calls = readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').length;
  const files = git('ls-tree', '--name-only', 'refs/alran-ultra/demo/integration').trim().split('\n');
  console.log(`Finished: ${foldAll(readLog(paths.events)).finished?.status ?? 'no'}`);
  console.log(`Pieces delivered: ${String(files.length)} of ${String(LEAVES.length)}`);
  console.log(`Workers started: ${String(calls)} (${String(LEAVES.length)} without any crash)`);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
