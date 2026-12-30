/** The process of one run, with a stand-in for `alran exec` and for Ultra; the scheduler process and its unit. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { autostartDaemon, daemonLog, daemonStatus, runDaemon, stopDaemon, unitFile } from '../src/daemon.js';
import { importWebSchedules } from '../src/migrate.js';
import { alive } from '../src/processes.js';
import { executeRun, type RunnerHost, type UltraDriver, type UltraLook } from '../src/runner.js';
import { ScheduleService } from '../src/service.js';
import type { RunRecord, ScheduleInput } from '../src/types.js';

const fake = fileURLToPath(new URL('./fixtures/fake-alran.mjs', import.meta.url));

let dir: string;
let folder: string;
let service: ScheduleService;
let started: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-runner-'));
  folder = path.join(dir, 'project');
  mkdirSync(folder);
  started = [];
  service = new ScheduleService({
    dataDir: dir,
    alran: [process.execPath, fake],
    autoStart: false,
    spawnRunner: (runId) => void started.push(runId),
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const host: RunnerHost = { pollMs: 10, priceOf: () => ({ input: 1, output: 4 }) };

async function queued(input: ScheduleInput): Promise<RunRecord> {
  const schedule = await service.create({ cwd: folder, kind: 'prompt', timeLimit: '30m', every: '1h', ...input });
  return service.runNow(schedule.id);
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done(); tries += 1) {
    if (tries > 500) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('a prompt run', () => {
  it('calls alran exec with the limits of the schedule and records the answer, the cost and the session', async () => {
    const run = await queued({ text: 'succeed', model: 'custom_provider:mock/m', permission: 'full' });
    await executeRun(service, run.id, host);
    expect(service.run(run.id)).toMatchObject({ status: 'succeeded', sessionId: 'session-1', tokens: 1_500_000, costUsd: 3 });
    expect(service.log(run.id)).toContain('all done');
    const [call] = readFileSync(path.join(dir, 'fake-alran.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; scheduled: string });
    expect(call!.scheduled).toBe(run.id);
    expect(call!.args).toEqual(['exec', '--cwd', folder, '--permission', 'full', '--timeout', '1800s', '--output-format', 'json', '--model', 'custom_provider:mock/m', '--input', '-']);
  });

  it('leaves the cost open when nobody knows the price', async () => {
    const run = await queued({ text: 'succeed' });
    await executeRun(service, run.id, { pollMs: 10 });
    expect(service.run(run.id).costUsd).toBeUndefined();
  });

  it.each([
    ['fail', 'failed', /the model refused/u],
    ['run out', 'timeout', /Run timeout/u],
    ['crash', 'failed', /without a result \(exit 70\)\. something broke/u],
  ])('records "%s" as %s', async (text, status, error) => {
    const run = await queued({ text });
    await executeRun(service, run.id, host);
    expect(service.run(run.id)).toMatchObject({ status, error: expect.stringMatching(error) });
  });

  it('ends the process when the run is cancelled', async () => {
    const run = await queued({ text: 'hang' });
    const working = executeRun(service, run.id, host);
    await until(() => service.run(run.id).child !== undefined);
    await service.cancel(run.id);
    await working;
    expect(service.run(run.id).status).toBe('cancelled');
    expect(alive(service.run(run.id).child!)).toBe(false);
  });

  it('ends a process that goes on beyond its time limit', async () => {
    const run = await queued({ text: 'hang', timeLimit: '1s' });
    await executeRun(service, run.id, { pollMs: 10, overrunMs: 0 });
    expect(service.run(run.id)).toMatchObject({ status: 'timeout', error: /beyond its time limit/u });
  });

  it('fails without starting anything when the folder is gone', async () => {
    const run = await queued({ text: 'succeed' });
    rmSync(folder, { recursive: true });
    await executeRun(service, run.id, host);
    expect(service.run(run.id)).toMatchObject({ status: 'failed', error: /no folder/u });
    expect(existsSync(path.join(dir, 'fake-alran.jsonl'))).toBe(false);
  });

  it('works only once, also when two processes are given the same run', async () => {
    const run = await queued({ text: 'succeed' });
    await Promise.all([executeRun(service, run.id, host), executeRun(service, run.id, host)]);
    expect(readFileSync(path.join(dir, 'fake-alran.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });
});

describe('an Ultra run', () => {
  function driver(looks: UltraLook[], calls: string[]): UltraDriver {
    return {
      start: async (task) => {
        calls.push(`start ${task.text} ${String(task.budgetUsd)}`);
        return 'u-1';
      },
      attach: () => ({
        look: () => (looks.length > 1 ? looks.shift() : looks[0]),
        keep: async () => undefined,
        stop: async () => {
          calls.push('stop');
          looks.splice(0, looks.length, { lines: ['stopped'], seen: 9, paused: false, ended: { ok: false, reason: 'you asked for it' } });
        },
      }),
    };
  }
  const working: UltraLook = { lines: ['planning'], seen: 1, paused: false, usd: 0.5 };
  const ultra = (): Promise<RunRecord> => queued({ kind: 'ultra', text: 'Add a dark mode', budgetUsd: 2, timeLimit: null });

  it('starts it, follows it, and records cost and branch', async () => {
    const calls: string[] = [];
    const run = await ultra();
    await executeRun(service, run.id, {
      ...host,
      ultra: driver([working, { lines: ['done'], seen: 2, paused: false, usd: 1.25, tokens: 900, branch: 'ultra/u-1', ended: { ok: true, reason: 'proven' } }], calls),
    });
    expect(service.run(run.id)).toMatchObject({ status: 'succeeded', ultraRunId: 'u-1', costUsd: 1.25, branch: 'ultra/u-1' });
    expect(service.log(run.id)).toMatch(/planning[\s\S]*done/u);
    expect(calls).toEqual(['start Add a dark mode 2']);
  });

  it('stops it on cancel', async () => {
    const calls: string[] = [];
    const run = await ultra();
    const busy = executeRun(service, run.id, { ...host, ultra: driver([working], calls) });
    await until(() => service.run(run.id).ultraRunId !== undefined);
    await service.cancel(run.id);
    await busy;
    expect(service.run(run.id).status).toBe('cancelled');
    expect(calls).toContain('stop');
  });

  it('lets go of a paused run without counting it as a failure', async () => {
    const run = await ultra();
    await executeRun(service, run.id, { ...host, ultra: driver([{ lines: [], seen: 1, paused: true }], []) });
    expect(service.run(run.id)).toMatchObject({ status: 'cancelled', error: /alran ultra resume u-1/u });
    expect(service.get(run.scheduleId).failures).toBe(0);
  });

  it('only watches again after its watcher was lost: it never starts a second run', async () => {
    const calls: string[] = [];
    const run = await ultra();
    service.takeOver(run.id, { pid: 2 ** 30, identity: 'gone' });
    service.note(run.id, { ultraRunId: 'u-1' });
    await service.tick();
    await executeRun(service, run.id, { ...host, ultra: driver([{ lines: [], seen: 3, paused: false, ended: { ok: true, reason: '' } }], calls) });
    expect(service.run(run.id).status).toBe('succeeded');
    expect(calls).toEqual([]);
  });
});

describe('the scheduler process', () => {
  it('ticks, says that it runs, is the only one, and stops', async () => {
    const lines: string[] = [];
    const stop = new AbortController();
    let ticks = 0;
    const running = runDaemon({
      dataDir: dir,
      version: '1',
      tickMs: 10,
      write: (line) => lines.push(line),
      signal: stop.signal,
      tick: async () => {
        ticks += 1;
        if (ticks > 1) throw new Error('disk full');
      },
    });
    await until(() => ticks > 3);
    expect(daemonStatus(dir)).toMatchObject({ running: true, pid: process.pid, version: '1', lastTickAt: expect.any(Number) });
    await expect(runDaemon({ dataDir: dir, version: '1', write: () => undefined, tick: async () => undefined })).rejects.toThrow(/already/u);
    stop.abort();
    await running;
    expect(daemonStatus(dir)).toEqual({ running: false });
    // The same error is told once, not every tick.
    expect(lines.filter((line) => line.includes('disk full'))).toHaveLength(1);
    expect(await stopDaemon(dir)).toBeUndefined();
    expect(daemonLog(dir)).toBe('No log yet.');
  });

  it('does not add a full period after a fast tick', async () => {
    const period = 120;
    const work = 80;
    const started: number[] = [];
    const stop = new AbortController();
    const running = runDaemon({
      dataDir: dir,
      version: '1',
      tickMs: period,
      write: () => undefined,
      signal: stop.signal,
      tick: async () => {
        started.push(Date.now());
        if (started.length < 4) await new Promise((done) => setTimeout(done, work));
      },
    });
    await until(() => started.length >= 4);
    stop.abort();
    await running;
    const gap = started[1]! - started[0]!;
    expect(gap).toBeGreaterThanOrEqual(period - 5);
    // The following tick should begin one period after the previous start,
    // not one period after the previous work completed.
    expect(gap).toBeLessThan(period + work / 2);
  });

  it('keeps the tick cadence when a tick runs long', async () => {
    // A tick that takes longer than the period must not push every later tick back:
    // the clock is looked at every period, not every period plus the work of the
    // last tick (the docs promise the clock is looked at every five seconds).
    const period = 20;
    const work = 300;
    const started: number[] = [];
    const ended: number[] = [];
    const stop = new AbortController();
    const running = runDaemon({
      dataDir: dir,
      version: '1',
      tickMs: period,
      write: () => undefined,
      signal: stop.signal,
      tick: async () => {
        started.push(Date.now());
        if (started.length < 4) await new Promise((done) => setTimeout(done, work));
        ended.push(Date.now());
      },
    });
    await until(() => started.length >= 4);
    stop.abort();
    await running;
    // Tick 1 runs long. The next tick must follow one period after it, not one period
    // plus the work of tick 1: a tick that slept the period after its work would leave
    // a gap of about work + period.
    const gap = started[1]! - ended[0]!;
    // Timers and `Date.now()` round to whole milliseconds on their own, so a timer can
    // look a millisecond early. The test above allows for it in the same way.
    expect(gap).toBeGreaterThanOrEqual(period - 5);
    expect(gap).toBeLessThan(period + work / 2);
  });

  it('installs a user unit that leaves running work alone when it stops', async () => {
    const calls: string[] = [];
    const env = { XDG_CONFIG_HOME: path.join(dir, 'config'), PATH: '/usr/bin' };
    const input = { alran: ['/usr/bin/node', '/opt/al ran/cli.js'], dataDir: dir, env, platform: 'linux' as const, systemctl: (args: readonly string[]) => void calls.push(args.join(' ')) };
    const file = await autostartDaemon({ ...input, on: true });
    expect(readFileSync(file, 'utf8')).toContain('ExecStart="/usr/bin/node" "/opt/al ran/cli.js" "schedule" "daemon" "run"');
    expect(readFileSync(file, 'utf8')).toContain('KillMode=process');
    expect(calls).toEqual(['daemon-reload', 'enable --now alran-scheduler.service']);
    await autostartDaemon({ ...input, on: false });
    expect(existsSync(file)).toBe(false);
    await expect(autostartDaemon({ ...input, on: true, systemctl: () => 'no bus' })).rejects.toThrow(/no bus/u);
    await expect(autostartDaemon({ ...input, on: true, platform: 'darwin' })).rejects.toThrow(/systemd/u);
    expect(unitFile({ alran: ['a$b'], dataDir: dir, path: '' })).toContain('"a$$b"');
  });
});

describe('schedules of the old web scheduler', () => {
  it('move over once: waiting ones still start, settled ones stay visible and off', async () => {
    const past = Date.now() - 60_000;
    const future = Date.now() + 3_600_000;
    const legacy = [
      { id: 'a', at: future, cwd: folder, goal: 'later', budget: '2', worker: 'p/m', planOnly: true, state: 'pending' as const },
      { id: 'b', at: past, cwd: folder, goal: 'overdue', state: 'pending' as const },
      { id: 'c', at: past, cwd: folder, goal: 'was started', state: 'started' as const, runId: 'u-9' },
      { id: 'd', at: past, cwd: folder, goal: 'did not', state: 'failed' as const, error: 'no model' },
      { id: 'e', at: past, cwd: 'not/absolute', goal: 'broken', state: 'pending' as const },
    ];
    expect(importWebSchedules(service, legacy)).toEqual(['a', 'b', 'c', 'd']);
    expect(importWebSchedules(service, legacy)).toEqual(['a', 'b', 'c', 'd']);
    const byText = Object.fromEntries(service.list().map((entry) => [entry.text, entry]));
    expect(Object.keys(byText)).toHaveLength(4);
    expect(byText.later).toMatchObject({ kind: 'ultra', budgetUsd: 2, model: 'p/m', planOnly: true, nextAt: future, enabled: true, missed: 'run-once' });
    expect(byText.overdue).toMatchObject({ budgetUsd: 5, nextAt: past, enabled: true });
    expect(byText['was started']).toMatchObject({ enabled: false, nextAt: null, pausedReason: /u-9/u });
    expect(byText['did not']).toMatchObject({ enabled: false, pausedReason: /no model/u });
    await service.tick();
    expect(service.runs(byText.overdue!.id)).toMatchObject([{ status: 'starting' }]);
    expect(started).toHaveLength(1);
  });
});
