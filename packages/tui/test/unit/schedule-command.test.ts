import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ScheduleService } from '@alran/schedule';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerScheduleCommand, scheduleInputFrom } from '../../src/cli/schedule-command.js';

let dir: string;
let service: ScheduleService;
let out: string;
let errors: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-schedule-cli-'));
  service = new ScheduleService({ dataDir: dir, alran: ['alran'], autoStart: false, spawnRunner: () => undefined });
  out = '';
  errors = '';
});

afterEach(() => {
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function alran(...args: string[]): Promise<string> {
  out = '';
  errors = '';
  const program = new Command().name('alran').enablePositionalOptions().exitOverride();
  registerScheduleCommand(program, {
    write: (text) => {
      out += text;
    },
    fail: (text) => {
      errors += text;
    },
    service: async () => service,
  });
  await program.parseAsync(['schedule', ...args], { from: 'user' });
  return out;
}

const add = (...extra: string[]): Promise<string> =>
  alran('add', '--prompt', 'Update the changelog', '--every', '1d', '--time-limit', '20m', '--cwd', dir, '--timezone', 'UTC', '--name', 'changelog', ...extra);

describe('alran schedule', () => {
  it('sends only what was typed, and clears with an empty value', () => {
    expect(scheduleInputFrom({})).toEqual({});
    expect(scheduleInputFrom({ model: '', budget: '', timeLimit: '', planOnly: false })).toEqual({ model: null, budgetUsd: null, timeLimit: null, planOnly: false });
    expect(() => scheduleInputFrom({ ultra: 'a', prompt: 'b' })).toThrow(/either/u);
  });

  it('creates, lists, shows, edits, pauses, enables and deletes', async () => {
    expect(await add()).toMatch(/Created s[0-9a-f]{8} "changelog": every 1d/u);
    expect(await alran()).toContain('changelog  ·  every 1d');
    expect(await alran('show', 'changelog')).toMatch(/Permission\s+smart/u);
    expect(await alran('edit', 'changelog', '--every', '2h')).toContain('every 2h');
    expect(await alran('pause', 'changelog')).toContain('Paused');
    expect(JSON.parse(await alran('show', 'changelog', '--json'))).toMatchObject({ enabled: false, overlap: false });
    expect(await alran('enable', 'changelog')).toContain('Enabled');
    expect(await alran('delete', 'changelog')).toContain('Deleted');
    expect(JSON.parse(await alran('list', '--json')).schedules).toEqual([]);
  });

  it('runs now and shows history, log and cancellation', async () => {
    await add();
    expect(await alran('run', 'changelog')).toContain('started in the background');
    const [run] = JSON.parse(await alran('history', '--json')) as { id: string }[];
    service.store.appendLog(run!.id, 'working on it\n');
    expect(await alran('log', run!.id)).toContain('working on it');
    expect(await alran('history', 'changelog')).toContain('starting');
    expect(await alran('cancel', run!.id)).toContain('asked to stop');
    expect(await alran('config', '--max-parallel', '3')).toContain('Parallel runs: 3');
  });

  it('lets a scheduled run look and pause, but not make itself more work', async () => {
    await add();
    process.env.ALRAN_SCHEDULED_RUN = 's00000000-abcdefgh';
    try {
      for (const args of [['edit', 'changelog', '--every', '1h'], ['run', 'changelog'], ['enable', 'changelog']]) {
        await alran(...args);
        expect(errors).toMatch(/scheduled run cannot/u);
      }
      await add('--name', 'another');
      expect(errors).toMatch(/scheduled run cannot/u);
      expect(await alran('list')).toContain('changelog');
      expect(await alran('pause', 'changelog')).toContain('Paused');
      expect(service.list()).toHaveLength(1);
      expect(service.runs()).toEqual([]);
    } finally {
      delete process.env.ALRAN_SCHEDULED_RUN;
    }
  });

  it('says what is wrong and fails', async () => {
    await alran('add', '--prompt', 'x', '--every', '1d', '--cwd', dir);
    expect(errors).toMatch(/time limit/u);
    expect(process.exitCode).toBe(1);
    await alran('show', 'nothing');
    expect(errors).toMatch(/no schedule/u);
    await add('--permission', 'everything');
    expect(errors).toMatch(/smart/u);
  });
});
