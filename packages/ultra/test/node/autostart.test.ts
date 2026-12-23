import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  acquireLease,
  autostart,
  FileLog,
  launch,
  pause,
  processAlive,
  runDir,
  unattended,
} from '../../src/node/index.js';
import { tempDir } from './helpers.js';

function start(project: string, runId: string): FileLog {
  const log = new FileLog(runDir(project, runId).events);
  const limits = { usd: null, tokens: null, requests: null, deadline: null };
  log.append({ type: 'run.created', runId, limits, input: null }, 1);
  return log;
}

describe('bringing runs back', () => {
  it('finds the runs that nobody drives', () => {
    const project = tempDir();
    start(project, 'orphan');
    start(project, 'driven');
    acquireLease(runDir(project, 'driven').lease);
    start(project, 'over').append({ type: 'run.finished', status: 'succeeded', reason: 'done' }, 2);
    start(project, 'damaged');
    writeFileSync(runDir(project, 'damaged').events, 'rubbish\n');
    const runs = ['orphan', 'driven', 'over', 'damaged', 'deleted'].map((runId) => ({ runId, project }));
    expect(unattended(runs).map((run) => run.runId)).toEqual(['orphan']);
  });

  it('starts a process in a session of its own with its output in a file', async () => {
    const log = path.join(tempDir(), 'logs', 'supervisor.log');
    const pid = await launch({ argv: ['/bin/sh', '-c', 'echo hello; sleep 30'], cwd: tempDir(), log });
    for (let tries = 0; tries < 50 && readFileSync(log, 'utf8') === ''; tries += 1) await pause(20);
    expect(readFileSync(log, 'utf8')).toBe('hello\n');
    // Being the leader of its own group is what lets it outlive the terminal.
    expect(processAlive(-pid)).toBe(true);
    process.kill(-pid, 'SIGKILL');
    await expect(launch({ argv: ['/no/such/program'], cwd: tempDir(), log })).rejects.toThrow('ENOENT');
  });

  it('writes a unit that systemd reads the way it was meant', () => {
    const input = { home: '/home/x', argv: ['/bin/echo', 'a "b" $HOME 50%'], path: '/usr/bin:/bin' };
    const unit = autostart({ ...input, platform: 'linux' })!;
    expect(unit.content).toContain('ExecStart="/bin/echo" "a \\"b\\" $$HOME 50%%"');
    const file = path.join(tempDir(), 'alran-ultra.service');
    writeFileSync(file, unit.content);
    const check = spawnSync('systemd-analyze', ['verify', '--user', file], { encoding: 'utf8' });
    if (!check.error) expect(check.stderr).not.toContain('alran-ultra.service');
    expect(autostart({ ...input, argv: ['a&b'], platform: 'darwin' })!.content).toContain('<string>a&amp;b</string>');
    expect(autostart({ ...input, platform: 'win32' })).toBeUndefined();
  });
});
