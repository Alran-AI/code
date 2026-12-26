/** The life of a schedule and the rules for starting runs, on a clock the test moves. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { self } from '../src/processes.js';
import { HISTORY_PER_SCHEDULE, ScheduleService } from '../src/service.js';
import type { ScheduleInput } from '../src/types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2027-01-04T08:00:00Z');

let dir: string;
let folder: string;
let time: number;
let started: string[];

const make = (): ScheduleService =>
  new ScheduleService({
    dataDir: dir,
    alran: ['alran'],
    now: () => time,
    autoStart: false,
    spawnRunner: (runId) => void started.push(runId),
  });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-schedule-'));
  folder = path.join(dir, 'project');
  mkdirSync(folder);
  time = START;
  started = [];
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const prompt = (extra: ScheduleInput = {}): ScheduleInput => ({
  name: 'nightly',
  cwd: folder,
  kind: 'prompt',
  text: 'Fix what the tests say',
  timeLimit: '30m',
  every: '1h',
  timezone: 'UTC',
  ...extra,
});

/** The process of a run says that it is at work. */
const work = (service: ScheduleService, runId: string) => service.takeOver(runId, self())!;

describe('what a schedule may be', () => {
  it('requires a limit and takes only what its kind can hold', async () => {
    const service = make();
    await expect(service.create(prompt({ timeLimit: null }))).rejects.toThrow(/time limit/u);
    await expect(service.create(prompt({ budgetUsd: 3 }))).rejects.toThrow(/budget/u);
    await expect(service.create(prompt({ kind: 'ultra', timeLimit: null }))).rejects.toThrow(/budget or a time limit/u);
    await expect(service.create(prompt({ kind: 'ultra', permission: 'full' }))).rejects.toThrow(/isolated/u);
    await expect(service.create(prompt({ permission: 'off' as never }))).rejects.toThrow(/permission/u);
    await expect(service.create(prompt({ cron: '0 3 * * *' }))).rejects.toThrow(/one of/u);
    await expect(service.create(prompt({ every: undefined }))).rejects.toThrow(/when/u);
    await expect(service.create(prompt({ every: '10s' }))).rejects.toThrow(/one minute/u);
    await expect(service.create(prompt({ every: undefined, at: '2026-01-01 00:00' }))).rejects.toThrow(/future/u);
    await expect(service.create(prompt({ cwd: path.join(dir, 'gone') }))).rejects.toThrow(/no folder/u);
    await expect(service.create(prompt({ cwd: 'relative' }))).rejects.toThrow(/absolute/u);
    await expect(service.create({ ...prompt(), surprise: 1 } as never)).rejects.toThrow(/no field/u);
    expect(service.list()).toEqual([]);
  });

  it('starts careful: smart permission, missed repeats skipped, no overlap, stops after three failures', async () => {
    const service = make();
    expect(await service.create(prompt())).toMatchObject({ permission: 'smart', missed: 'skip', overlap: false, maxFailures: 3, enabled: true, nextAt: START + HOUR });
    expect(await service.create(prompt({ name: 'once', every: undefined, at: '+1h' }))).toMatchObject({ missed: 'run-once' });
  });
});

describe('life cycle', () => {
  it('creates, edits, pauses, resumes and deletes', async () => {
    const service = make();
    const made = await service.create(prompt());
    expect(service.get('nightly').id).toBe(made.id);
    expect(service.get(made.id.slice(0, 5)).id).toBe(made.id);

    time += MINUTE;
    const edited = await service.update(made.id, { name: 'every night', text: 'Something else' });
    expect(edited).toMatchObject({ name: 'every night', text: 'Something else', nextAt: START + HOUR, timeLimitMs: 30 * MINUTE });
    expect(await service.update(made.id, { cron: '0 3 * * *' })).toMatchObject({ nextAt: Date.parse('2027-01-05T03:00:00Z'), whenText: 'cron 0 3 * * * (UTC)' });

    expect(await service.setEnabled(made.id, false)).toMatchObject({ enabled: false, nextAt: null });
    time += 48 * HOUR;
    // What fell due while it was paused is not made up for.
    expect(await service.setEnabled(made.id, true)).toMatchObject({ nextAt: Date.parse('2027-01-07T03:00:00Z') });

    service.remove(made.id);
    expect(service.list()).toEqual([]);
    expect(() => service.get(made.id)).toThrow(/no schedule/u);
  });

  it('changes the kind of run and drops what only the other kind knows', async () => {
    const service = make();
    const made = await service.create(prompt({ permission: 'full' }));
    expect(await service.update(made.id, { kind: 'ultra', budgetUsd: 2 })).toMatchObject({ kind: 'ultra', permission: 'smart', budgetUsd: 2 });
    const back = await service.update(made.id, { kind: 'prompt' });
    expect(back.budgetUsd).toBeUndefined();
  });

  it('keeps a one-time schedule that had its turn, and wants a new time to enable it', async () => {
    const service = make();
    const made = await service.create(prompt({ every: undefined, at: '2027-01-04 09:00' }));
    await service.setEnabled(made.id, false);
    time += 2 * HOUR;
    await expect(service.setEnabled(made.id, true)).rejects.toThrow(/passed/u);
    expect(await service.update(made.id, { at: '2027-01-05 09:00', enabled: true })).toMatchObject({ enabled: true });
  });
});

describe('due times', () => {
  it('claims one exactly once, also across several processes of the same data', async () => {
    const [first, second] = [make(), make()];
    const made = await first.create(prompt());
    time = START + HOUR;
    await first.tick();
    await second.tick();
    await first.tick();
    expect(started).toHaveLength(1);
    expect(second.runs(made.id)).toMatchObject([{ status: 'starting', trigger: 'due', dueAt: START + HOUR }]);
    expect(first.get(made.id).nextAt).toBe(START + 2 * HOUR);
  });

  it('skips what was missed, or runs it once, as the schedule says', async () => {
    const service = make();
    const skipping = await service.create(prompt({ name: 'skipping' }));
    const catching = await service.create(prompt({ name: 'catching', missed: 'run-once' }));
    time = START + 10 * HOUR + 30 * MINUTE;
    await service.tick();
    expect(service.runs(skipping.id)).toMatchObject([{ status: 'skipped', trigger: 'missed', error: /not running/u }]);
    expect(service.runs(catching.id)).toMatchObject([{ status: 'starting', trigger: 'missed' }]);
    // Ten missed times are one run, and the clock goes on from now.
    expect(service.get(catching.id).nextAt).toBe(START + 11 * HOUR);
    expect(started).toHaveLength(1);
  });

  it('counts a small delay as on time', async () => {
    const service = make();
    const made = await service.create(prompt());
    time = START + HOUR + 4 * MINUTE;
    await service.tick();
    expect(service.runs(made.id)).toMatchObject([{ status: 'starting', trigger: 'due' }]);
  });

  it('does not overlap runs of one schedule unless allowed', async () => {
    const service = make();
    const single = await service.create(prompt({ name: 'single' }));
    time = START + HOUR;
    await service.tick();
    work(service, started[0]!);
    time = START + 2 * HOUR;
    await service.tick();
    expect(service.runs(single.id).map((run) => run.status)).toEqual(['skipped', 'running']);
    await expect(service.runNow(single.id)).rejects.toThrow(/already/u);

    const many = await service.create(prompt({ name: 'many', overlap: true }));
    await service.runNow(many.id);
    await service.runNow(many.id);
    expect(service.runs(many.id)).toHaveLength(2);
  });

  it('holds back runs beyond the parallel limit and starts them when a slot is free', async () => {
    const service = make();
    service.configure({ maxParallel: 1 });
    const a = await service.create(prompt({ name: 'a' }));
    const b = await service.create(prompt({ name: 'b' }));
    time = START + HOUR;
    await service.tick();
    expect(started).toHaveLength(1);
    expect([...service.runs(a.id), ...service.runs(b.id)].map((run) => run.status).sort()).toEqual(['queued', 'starting']);
    work(service, started[0]!);
    service.finish(started[0]!, { status: 'succeeded' });
    await service.tick();
    expect(started).toHaveLength(2);
    expect(() => service.configure({ maxParallel: 0 })).toThrow(/between/u);
  });

  it('pauses itself after failures in a row; a success starts the count anew', async () => {
    const service = make();
    const made = await service.create(prompt({ maxFailures: 2 }));
    const run = async (status: 'failed' | 'succeeded' | 'timeout' | 'cancelled') => {
      const { id } = await service.runNow(made.id);
      work(service, id);
      service.finish(id, { status, ...(status === 'failed' ? { error: 'no model' } : {}) });
      time += 1;
    };
    await run('failed');
    await run('succeeded');
    await run('failed');
    await run('cancelled');
    expect(service.get(made.id)).toMatchObject({ enabled: true, failures: 1 });
    await run('timeout');
    expect(service.get(made.id)).toMatchObject({ enabled: false, nextAt: null, failures: 2, pausedReason: expect.stringMatching(/2 failed runs in a row/u) });
    time += 5 * HOUR;
    await service.tick();
    expect(service.runs(made.id).filter((entry) => entry.status === 'starting')).toEqual([]);
    expect(await service.setEnabled(made.id, true)).toMatchObject({ enabled: true, failures: 0 });
    expect(service.get(made.id).pausedReason).toBeUndefined();
  });
});

describe('cancel and delete', () => {
  it('ends a waiting run at once and asks a working one to stop', async () => {
    const service = make();
    service.configure({ maxParallel: 1 });
    const made = await service.create(prompt({ overlap: true }));
    const first = await service.runNow(made.id);
    const second = await service.runNow(made.id);
    expect(second.status).toBe('queued');
    expect(await service.cancel(second.id)).toMatchObject({ status: 'cancelled' });
    work(service, first.id);
    expect(await service.cancel(first.id)).toMatchObject({ status: 'running', cancelRequested: true });
    expect(service.cancelled(first.id)).toBe(true);
    service.finish(first.id, { status: 'cancelled' });
    await expect(service.cancel(first.id)).rejects.toThrow(/over/u);
  });

  it('does not delete under a working run unless forced, and the run then knows to stop', async () => {
    const service = make();
    const made = await service.create(prompt());
    const run = await service.runNow(made.id);
    work(service, run.id);
    expect(() => service.remove(made.id)).toThrow(/still going/u);
    service.remove(made.id, { force: true });
    expect(service.cancelled(run.id)).toBe(true);
    service.finish(run.id, { status: 'succeeded' });
    expect(service.store.read()).toMatchObject({ schedules: [], active: [] });
  });
});

describe('after a crash or restart', () => {
  const dead = { pid: 2 ** 30, identity: 'gone' };

  it('never starts a claimed run a second time', async () => {
    const service = make();
    const made = await service.create(prompt());
    time = START + HOUR;
    await service.tick();
    service.takeOver(started[0]!, dead);
    const after = make();
    await after.tick();
    expect(after.runs(made.id)).toMatchObject([{ status: 'failed', error: /not started again/u }]);
    expect(started).toHaveLength(1);
    // The late process of an old claim is refused.
    expect(after.takeOver(started[0]!, self())).toBeUndefined();
  });

  it('gives up on a process that never reported, but not before it had its time', async () => {
    const service = make();
    const made = await service.create(prompt());
    const run = await service.runNow(made.id);
    time += MINUTE;
    await service.tick();
    expect(service.run(run.id).status).toBe('starting');
    time += 5 * MINUTE;
    await service.tick();
    expect(service.run(run.id)).toMatchObject({ status: 'failed', error: /did not start/u });
    expect(started).toEqual([run.id]);
  });

  it('only watches an Ultra run again, a limited number of times', async () => {
    const service = make();
    const made = await service.create(prompt({ kind: 'ultra', budgetUsd: 1 }));
    const run = await service.runNow(made.id);
    service.takeOver(run.id, dead);
    service.note(run.id, { ultraRunId: 'u-1' });
    await service.tick();
    expect(started).toEqual([run.id, run.id]);
    expect(service.takeOver(run.id, dead)).toMatchObject({ ultraRunId: 'u-1', rewatched: 1 });
    for (let again = 0; again < 8; again += 1) {
      await service.tick();
      service.takeOver(run.id, dead);
    }
    expect(service.run(run.id).status).toBe('failed');
    expect(started).toHaveLength(6);
  });

  it('records a failure to start the process and does not retry it', async () => {
    const service = new ScheduleService({
      dataDir: dir,
      alran: ['/nonexistent/alran'],
      now: () => time,
      autoStart: false,
    });
    const made = await service.create(prompt());
    const run = await service.runNow(made.id);
    expect(run).toMatchObject({ status: 'failed', error: /could not be started/u });
    expect(service.get(made.id).failures).toBe(1);
  });

  it('keeps a damaged file as it is instead of starting over', async () => {
    const service = make();
    await service.create(prompt());
    const file = path.join(dir, 'schedule', 'schedules.json');
    writeFileSync(file, '{ not json');
    await expect(service.create(prompt())).rejects.toThrow(/damaged/u);
    await expect(service.tick()).rejects.toThrow(/damaged/u);
  });
});

describe('history', () => {
  it('is kept up to a limit, with the log beside each run', async () => {
    const service = make();
    const made = await service.create(prompt());
    let first = '';
    for (let n = 0; n < HISTORY_PER_SCHEDULE + 3; n += 1) {
      const { id } = await service.runNow(made.id);
      first ||= id;
      work(service, id);
      service.store.appendLog(id, `line ${n}\n`);
      service.finish(id, { status: 'succeeded' });
      time += 1;
    }
    expect(service.store.runIds(made.id).length).toBeLessThanOrEqual(HISTORY_PER_SCHEDULE);
    expect(existsSync(service.store.logFile(first))).toBe(false);
    const [latest] = service.runs(made.id);
    expect(service.log(latest!.id)).toBe(`line ${HISTORY_PER_SCHEDULE + 2}\n`);
    expect(() => service.log('../../etc/passwd')).toThrow(/no run/u);
  });
});
