import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { unitFile } from '../../src/server/daemon.js';
import { EventHub } from '../../src/server/events.js';
import { api } from '../../client/src/lib/api.js';
import { matchFiles } from '../../src/server/git.js';
import { MetaStore } from '../../src/server/meta.js';
import { Scheduler } from '../../src/server/scheduler.js';
import { networkMounts, onNetwork, within } from '../../src/server/paths.js';
import { warningsFor } from '../../src/server/health.js';
import { kindOf, looksLikeAlran } from '../../src/server/processes.js';
import { costsByRole, runningSteps } from '../../src/server/runs.js';
import { resolveSettings } from '../../src/server/settings.js';
import { Transcript } from '../../src/server/transcript.js';
import { sumUsage } from '../../src/server/usage.js';

describe('transcript', () => {
  it('joins the chunks of one message and starts a new one after a tool call', () => {
    const transcript = new Transcript();
    const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk' as const, messageId: 'm', content: { type: 'text' as const, text } });
    transcript.apply(chunk('Hello '));
    expect(transcript.apply(chunk('world'))).toEqual([{ type: 'append', id: expect.any(String), text: 'world' }]);
    transcript.apply({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'false' } });
    transcript.apply(chunk('after'));
    expect(transcript.entries.map((entry) => entry.kind)).toEqual(['assistant', 'tool', 'assistant']);
  });

  it('shows an answered question in words, not as the block written for the model', () => {
    const transcript = new Transcript();
    const answer = (messageId: string, text: string) =>
      transcript.apply({ sessionUpdate: 'user_message_chunk', messageId, content: { type: 'text', text } });
    answer('a', '<questionnaire-response>\n  <requestId>x</requestId>\n</questionnaire-response>\n\nColour: Violet');
    answer('b', '<questionnaire-response><requestId>y</requestId></questionnaire-response>');
    expect(transcript.entries).toMatchObject([{ text: 'Colour: Violet' }, { text: 'Answered a question' }]);
  });

  it('shows an attached file by name, as it looked when it was sent', () => {
    const transcript = new Transcript();
    const text = 'Look\n\nReferenced resource: facts.txt (file:///data/web/uploads/s/1-facts.txt)';
    transcript.apply({ sessionUpdate: 'user_message_chunk', messageId: 'm', content: { type: 'text', text } });
    expect(transcript.entries).toMatchObject([{ text: 'Look\n📎 facts.txt' }]);
  });

  it('keeps reasoning and answer whole when the model interleaves them', () => {
    const transcript = new Transcript();
    const send = (sessionUpdate: 'agent_thought_chunk' | 'agent_message_chunk', text: string, messageId = 'm1') =>
      transcript.apply({ sessionUpdate, messageId, content: { type: 'text', text } });
    send('agent_thought_chunk', 'Let me respond in ');
    send('agent_message_chunk', 'Ich ');
    send('agent_thought_chunk', 'German.');
    send('agent_message_chunk', 'bin Alran Code.');
    send('agent_message_chunk', 'A later message.', 'm2');
    expect(transcript.entries).toMatchObject([
      { kind: 'thought', text: 'Let me respond in German.' },
      { kind: 'assistant', text: 'Ich bin Alran Code.' },
      { kind: 'assistant', text: 'A later message.' },
    ]);
    expect(transcript.entries).toHaveLength(3);
  });

  it('keeps one card per call, with output, exit code and duration', () => {
    let now = 1000;
    const transcript = new Transcript(() => now);
    transcript.apply({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'false' } });
    now = 3500;
    transcript.apply({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      status: 'completed',
      rawOutput: { content: [{ type: 'text', text: 'boom' }], details: { execution: { exitCode: 1 } } },
    });
    expect(transcript.entries).toHaveLength(1);
    expect(transcript.entries[0]).toMatchObject({ name: 'bash', status: 'failed', exitCode: 1, output: 'boom', durationMs: 2500 });
  });

  it('shows edits as diffs and keeps the todo list', () => {
    const transcript = new Transcript();
    transcript.apply({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'edit', status: 'completed', rawInput: { file_path: '/a', old_string: 'x', new_string: 'y' } });
    transcript.apply({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'todowrite', status: 'completed', rawInput: { todos: [{ content: 'Do it', status: 'in_progress' }] } });
    expect(transcript.entries[0]).toMatchObject({ diffs: [{ path: '/a', oldText: 'x', newText: 'y' }] });
    expect(transcript.todos).toEqual([{ content: 'Do it', status: 'in_progress' }]);
  });
});

it('tells a browser to resync when the buffer no longer reaches back', () => {
  const hub = new EventHub(2);
  for (let i = 0; i < 5; i += 1) hub.publish({ type: 'sessions' });
  const seen: string[] = [];
  hub.subscribe(`${hub.epoch}:1`, (event) => seen.push(event.data))();
  expect(seen).toEqual(['{"type":"resync"}']);
  seen.length = 0;
  hub.subscribe(`${hub.epoch}:3`, (event) => seen.push(event.id))();
  expect(seen).toEqual([`${hub.epoch}:4`, `${hub.epoch}:5`]);
});

it('takes host and port from flags, then environment, then config.yaml', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alran-web-settings-'));
  try {
    expect(resolveSettings({}, {}, dir)).toEqual({ host: '127.0.0.1', port: 4747 });
    writeFileSync(path.join(dir, 'config.yaml'), 'web:\n  host: 0.0.0.0\n  port: 5000\n');
    expect(resolveSettings({}, {}, dir)).toEqual({ host: '0.0.0.0', port: 5000 });
    expect(resolveSettings({}, { ALRAN_WEB_HOST: 'localhost', ALRAN_WEB_PORT: '5001' }, dir)).toEqual({ host: 'localhost', port: 5001 });
    expect(resolveSettings({ port: '5002' }, { ALRAN_WEB_PORT: '5001' }, dir).port).toBe(5002);
    expect(() => resolveSettings({ port: 'x' }, {}, dir)).toThrow(/--port/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('writes a systemd unit that keeps the data directory', () => {
  const unit = unitFile({ alran: ['/usr/bin/node', '/opt/al ran/cli.js'], settings: { host: '127.0.0.1', port: 4800 }, dataDir: '/home/x/.alran', path: '/usr/bin' });
  expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/al ran/cli.js" "web" "--foreground" "--host" "127.0.0.1" "--port" "4800"');
  expect(unit).toContain('Environment="ALRAN_DATA_DIR=/home/x/.alran"');
});

it('recognizes Alran processes by their title or command line', () => {
  expect(looksLikeAlran(['alran-code'])).toBe(true);
  expect(looksLikeAlran(['alran-code acp'])).toBe(true);
  expect(looksLikeAlran(['/usr/bin/node', '/x/node_modules/alran/cli.js', 'exec'])).toBe(true);
  expect(looksLikeAlran(['/usr/bin/node', '/x/server.js'])).toBe(false);
  expect(looksLikeAlran(['grep', 'alran'])).toBe(false);
  expect(kindOf(['alran-code exec'], false)).toBe('exec');
  expect(kindOf(['alran-code'], true)).toBe('tui');
});

it('finds running steps and adds up cost per role from the run log', () => {
  const events = [
    { type: 'effect.intent', seq: 1, at: 10, run: 1, action: { key: 'a', kind: 'k', input: null }, model: { role: 'worker', model: 'm', endpoint: 'e' } },
    { type: 'effect.result', seq: 2, at: 20, key: 'a', outcome: { status: 'ok', value: null }, usage: { usd: 0.5, tokens: 100, requests: 2 } },
    { type: 'effect.intent', seq: 3, at: 30, run: 1, action: { key: 'b', kind: 'k', input: null } },
  ] as const;
  expect(runningSteps(events as never)).toEqual([{ key: 'b', startedAt: 30 }]);
  expect(costsByRole(events as never)).toEqual([{ role: 'worker', model: 'm', usd: 0.5, tokens: 100, requests: 2 }]);
});

it('sums usage per model and day and attaches the measured speed', () => {
  const ts = Date.parse('2026-01-02T10:00:00Z');
  const row = { model: 'p/m', ts, inputTokens: 10, outputTokens: 5, costUsd: 0.1 };
  expect(sumUsage([{ rows: [row, row] }], { '2026-01-02 m': { sum: 90, count: 3 } }).rows).toEqual([
    { day: '2026-01-02', model: 'p/m', input: 20, output: 10, cacheRead: 0, costUsd: 0.2, tokensPerSecond: 30 },
  ]);
});

it('warns before a disk or the memory is full', () => {
  const gib = 1024 ** 3;
  expect(warningsFor({ disks: [{ label: '/tmp', path: '/tmp', freeBytes: gib / 2, totalBytes: 16 * gib }], memory: { availableBytes: gib, totalBytes: 32 * gib }, load: [1, 1, 1], cpus: 6 })).toHaveLength(2);
});

it('ranks file names above paths when completing an @ mention', () => {
  expect(matchFiles(['docs/server.md', 'src/web/server.ts', 'observer/x.ts'], 'serv')).toEqual(['docs/server.md', 'src/web/server.ts', 'observer/x.ts']);
});

it('knows which folders are served over a network', () => {
  const table = [
    '/dev/sda1 / ext4 rw 0 0',
    'fusectl /sys/fs/fuse/connections fusectl rw 0 0',
    'user@host:/ /home/x/storage\\040box fuse.sshfs rw 0 0',
    'server:/data /mnt/data nfs4 rw 0 0',
  ].join('\n');
  const points = networkMounts(table);
  expect(points).toEqual(['/home/x/storage box', '/mnt/data']);
  expect(onNetwork('/home/x/storage box/project', points)).toBe(true);
  expect(onNetwork('/home/x/storage boxes', points)).toBe(false);
  expect(onNetwork('/home/x', points)).toBe(false);
});

it('gives up on a folder that does not answer', async () => {
  await expect(within(new Promise(() => undefined), 20)).rejects.toThrow(/not answering/u);
});

it('keeps only the folders used lately, the latest last', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alran-web-meta-'));
  try {
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ projects: Array.from({ length: 6404 }, (_, i) => `/p/${i}`) }));
    const meta = new MetaStore(dir);
    expect(meta.value.projects).toHaveLength(100);
    meta.seeProjects(['/p/new', '/p/6350']);
    expect(meta.value.projects).toHaveLength(100);
    expect(meta.value.projects.slice(-2)).toEqual(['/p/new', '/p/6350']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('never takes a cancelled or broken answer for an empty one', async () => {
  const controller = new AbortController();
  const cut = (abort: boolean) => async () => ({
    ok: true,
    status: 200,
    json: async () => {
      if (abort) controller.abort();
      throw new Error('cut off');
    },
  });
  try {
    vi.stubGlobal('fetch', cut(true));
    await expect(api('/api/files', { signal: controller.signal })).rejects.toThrow('cut off');
    vi.stubGlobal('fetch', cut(false));
    await expect(api('/api/files')).rejects.toThrow(/did not arrive whole/u);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('starts a scheduled run later with the same choices, plan only included', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alran-web-schedule-'));
  try {
    let now = 1_000;
    const started: unknown[] = [];
    const scheduler = new Scheduler(
      new MetaStore(dir),
      async (body) => (started.push(body), { runId: 'r', project: body.cwd }),
      () => undefined,
      () => now,
    );
    expect(() => scheduler.add({ cwd: '/w', goal: 'g', at: 500 })).toThrow(/future/u);
    scheduler.add({ cwd: '/w', goal: 'g', budget: '1', worker: 'p/m', planOnly: true, at: 2_000 });
    await scheduler.tick();
    expect(started).toEqual([]);
    now = 3_000;
    await scheduler.tick();
    await scheduler.tick();
    expect(started).toEqual([{ cwd: '/w', goal: 'g', budget: '1', worker: 'p/m', planOnly: true }]);
    expect(scheduler.list()).toMatchObject([{ state: 'started', runId: 'r' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
