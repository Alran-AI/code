import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ScheduleService } from '@alran/schedule';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Component } from '../../src/tui/rendering/component.js';
import { ScheduleFlow } from '../../src/tui/features/schedule/schedule-flow.js';

const UP = '\u001B[A';
const DOWN = '\u001B[B';
const RIGHT = '\u001B[C';
const ENTER = '\r';
const ESCAPE = '\u001B';
const BACKSPACE = '\u007F';
const CTRL_S = '\u0013';
const CTRL_U = '\u0015';

let dir: string;
let folder: string;
let service: ScheduleService;
let flow: ScheduleFlow;
let panel: Component | undefined;
let notices: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-schedule-tui-'));
  folder = path.join(dir, 'project');
  mkdirSync(folder);
  service = new ScheduleService({ dataDir: dir, alran: ['alran'], autoStart: false, spawnRunner: () => undefined });
  notices = [];
  panel = undefined;
  flow = new ScheduleFlow({
    workspaceDir: folder,
    service,
    appendNotice: (content) => notices.push(content),
    showPanel: (shown) => {
      panel = shown;
    },
    closePanel: () => {
      panel = undefined;
      return true;
    },
    requestRender: () => undefined,
    maxRows: () => 40,
  });
});

afterEach(() => {
  flow.stop();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line no-control-regex
const screen = (): string => panel!.render(110).join('\n').replaceAll(/\u001B\[[0-9;]*m/gu, '');
const press = (...keys: string[]): void => {
  for (const key of keys) panel!.handleInput!(key);
};
/** What the panel does after a key runs a moment later. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
async function shows(text: string): Promise<void> {
  for (let tries = 0; tries < 100 && !screen().includes(text); tries += 1) await settle();
  expect(screen()).toContain(text);
}

const make = () =>
  service.create({ name: 'nightly', cwd: folder, kind: 'prompt', text: 'Update the changelog', timeLimit: '20m', every: '1d' });

describe('/schedule', () => {
  it('shows an empty list and creates a schedule with the form', async () => {
    await flow.show('');
    expect(screen()).toContain('No schedules yet');
    expect(screen()).toContain('scheduler is not running');
    press('n');
    // Kind: Ultra goal, then the goal.
    press(DOWN, 'K', 'e', 'e', 'p', ' ', 'i', 't', ' ', 'g', 'r', 'e', 'e', 'n', 'x', BACKSPACE);
    // When: cron, then the expression.
    press(DOWN, RIGHT, DOWN, CTRL_U, '0 3 * * *');
    press(CTRL_S);
    await shows('Created "Keep it green"');
    expect(service.list()).toMatchObject([{ kind: 'ultra', text: 'Keep it green', budgetUsd: 5, when: { kind: 'cron', expression: '0 3 * * *' } }]);
  });

  it('keeps the form open and says what is missing', async () => {
    await flow.show('new');
    press(CTRL_S);
    await shows('Say what should be true at the end');
    expect(screen()).toContain('New schedule');
  });

  it('runs now, shows history and log, pauses, edits and deletes', async () => {
    const made = await make();
    await flow.show('');
    expect(screen()).toContain('nightly');
    press('r');
    await shows('Started in the background.');
    const [run] = service.runs(made.id);
    service.store.appendLog(run!.id, 'working on it\n');
    press('h');
    expect(screen()).toContain('starting');
    press(ENTER);
    expect(screen()).toContain('working on it');
    press(ESCAPE, 'c');
    await shows('Asked to stop.');
    expect(service.run(run!.id).cancelRequested).toBe(true);
    press(ESCAPE);
    press('p');
    await shows('Paused "nightly"');
    press('p');
    await shows('Enabled "nightly"');

    press(ENTER);
    expect(screen()).toMatch(/Permission\s+smart/u);
    press('e');
    // Down to the name and give it a new one.
    press(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, CTRL_U, 'daily', CTRL_S);
    await shows('Saved "daily"');
    expect(service.get(made.id)).toMatchObject({ name: 'daily', text: 'Update the changelog', timeLimitMs: 1_200_000 });

    press('d');
    expect(screen()).toContain('Delete "daily"');
    expect(screen()).toContain('It will be stopped');
    press('y');
    await shows('Deleted "daily"');
    expect(service.list()).toEqual([]);
    press(UP, ESCAPE);
    expect(panel).toBeUndefined();
  });

  it('answers its words in the transcript', async () => {
    await make();
    await flow.show('list');
    await flow.show('pause nightly');
    await flow.show('enable nightly');
    await flow.show('history');
    await flow.show('delete nightly');
    await flow.show('delete nightly');
    await flow.show('nonsense');
    await flow.show('help');
    expect(notices[0]).toContain('nightly');
    expect(notices.slice(1, 5)).toEqual(['Paused "nightly".', 'Enabled "nightly".', 'No runs yet.', 'Deleted "nightly".']);
    expect(notices[5]).toContain('no schedule');
    expect(notices[6]).toContain('does not know "nonsense"');
    expect(notices[7]).toContain('/schedule new');
  });
});
