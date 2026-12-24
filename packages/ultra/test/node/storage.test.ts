import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  acquireLease,
  agentCapacity,
  FileInbox,
  FileLog,
  fileNameFor,
  holderOf,
  LogReader,
  readLog,
  RunIndex,
  runDir,
  send,
  SystemWaker,
} from '../../src/node/index.js';
import { tempDir } from './helpers.js';

describe('the log file', () => {
  it('drops a line a crash cut off, and nothing else', () => {
    const file = path.join(tempDir(), 'run', 'events.jsonl');
    const log = new FileLog(file);
    log.append({ type: 'supervisor.started', pid: 1 }, 10);
    log.append({ type: 'supervisor.started', pid: 2 }, 20);
    log.close();
    appendFileSync(file, '{"seq":3,"at":30,"type":"supervisor.sta');
    const again = new FileLog(file);
    expect(again.read()).toHaveLength(2);
    expect(again.append({ type: 'supervisor.started', pid: 3 }, 40).seq).toBe(3);
    expect(readLog(file).map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('gives a reader only what is new, and never half a line', () => {
    const file = path.join(tempDir(), 'events.jsonl');
    const reader = new LogReader(file);
    expect(reader.news()).toEqual([]);
    const log = new FileLog(file);
    log.append({ type: 'supervisor.started', pid: 1 }, 10);
    expect(reader.news().map(({ seq }) => seq)).toEqual([1]);
    expect(reader.news()).toEqual([]);
    log.close();
    const line = Buffer.from('{"seq":2,"at":20,"type":"inbox.received","message":{"id":"1","kind":"steer","body":"größer"}}\n');
    // In the middle of the two bytes of one character.
    const middle = line.indexOf(0xC3) + 1;
    appendFileSync(file, line.subarray(0, middle));
    expect(reader.news()).toEqual([]);
    appendFileSync(file, line.subarray(middle));
    expect(reader.news()).toMatchObject([{ seq: 2, message: { body: 'größer' } }]);
  });

  it('refuses a log that is damaged in the middle', () => {
    const file = path.join(tempDir(), 'events.jsonl');
    writeFileSync(file, '{"seq":1,"at":1,"type":"supervisor.started","pid":1}\nrubbish\n');
    expect(() => new FileLog(file)).toThrow('damaged at line 2');
    writeFileSync(file, '{"seq":2,"at":1,"type":"supervisor.started","pid":1}\n');
    expect(() => readLog(file)).toThrow('gap');
  });

  it('never writes a secret, and folds what it wrote', () => {
    const file = path.join(tempDir(), 'events.jsonl');
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const event = new FileLog(file).append(
      {
        type: 'effect.result',
        key: 'x',
        outcome: { status: 'failed', error: `push with ${token} failed` },
        usage: { usd: 0, tokens: 0, requests: 0 },
      },
      1,
    );
    expect(readFileSync(file, 'utf8')).not.toContain(token);
    expect(JSON.stringify(event)).not.toContain(token);
  });
});

describe('the lease', () => {
  it('belongs to one living process', () => {
    const file = path.join(tempDir(), 'lease.json');
    const release = acquireLease(file);
    expect(release).toBeDefined();
    expect(acquireLease(file)).toBeUndefined();
    release!();
    expect(holderOf(file)).toBeUndefined();
    expect(acquireLease(file)).toBeDefined();
  });

  it('is free again when its holder is gone, even if the pid was reused', () => {
    const file = path.join(tempDir(), 'lease.json');
    writeFileSync(file, JSON.stringify({ pid: process.pid, identity: 'an earlier boot', since: 1 }));
    expect(holderOf(file)).toBeUndefined();
    expect(acquireLease(file)).toBeDefined();
  });

  it('recovers from a process that died while taking it', () => {
    const file = path.join(tempDir(), 'lease.json');
    mkdirSync(`${file}.lock`);
    expect(acquireLease(file)).toBeUndefined();
    utimesSync(`${file}.lock`, 1, 1);
    acquireLease(file);
    expect(acquireLease(file)).toBeDefined();
  });
});

describe('the inbox', () => {
  it('delivers in order and wakes the reader', async () => {
    const dir = path.join(tempDir(), 'inbox');
    const inbox = new FileInbox(dir);
    const changed = inbox.changed(new AbortController().signal);
    send(dir, { kind: 'steer', body: 'second' }, 2_000);
    send(dir, { kind: 'pause' }, 1_000);
    await changed;
    const messages = inbox.list();
    expect(messages.map((message) => message.kind)).toEqual(['pause', 'steer']);
    // Already waiting: resolves at once.
    await inbox.changed(new AbortController().signal);
    for (const { id } of messages) inbox.done(id);
    expect(inbox.list()).toEqual([]);
  });
});

describe('the waker', () => {
  const waker = new SystemWaker({ cwd: tempDir() });
  const never = new AbortController().signal;

  it('fires for the first event and ignores the rest', async () => {
    const wake = await waker.wait(
      [
        { kind: 'time', at: Date.now() + 60_000, why: 'late' },
        { kind: 'time', at: Date.now() + 20, why: 'soon' },
      ],
      never,
    );
    expect(wake?.why).toBe('soon');
  });

  it('notices a changed file, a finished process and a command that succeeds', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'signal');
    setTimeout(() => writeFileSync(file, 'x'), 100);
    const [changed, gone, command] = await Promise.all([
      waker.wait([{ kind: 'file', path: file, why: 'file' }], never),
      waker.wait([{ kind: 'process', pid: 2 ** 22 + 1, why: 'process' }], never),
      waker.wait([{ kind: 'command', command: `test -e '${file}'`, everyMs: 1_000, why: 'command' }], never),
    ]);
    expect([changed?.why, gone?.why, command?.why]).toEqual(['file', 'process', 'command']);
  });

  it('stops when told to', async () => {
    const abort = new AbortController();
    const waiting = waker.wait([{ kind: 'time', at: Date.now() + 1e12, why: 'far' }], abort.signal);
    abort.abort();
    expect(await waiting).toBeUndefined();
  });
});

describe('names and places', () => {
  it('keeps different keys apart and refuses ids that leave the directory', () => {
    expect(fileNameFor('work:a/b')).not.toBe(fileNameFor('work:a:b'));
    expect(fileNameFor('../../etc')).not.toContain('/');
    expect(() => runDir('/p', '../x')).toThrow('invalid run id');
  });

  it('remembers runs machine-wide', () => {
    const index = new RunIndex(tempDir());
    index.add({ runId: 'b', project: '/p' });
    index.add({ runId: 'a', project: '/q' });
    index.remove('b');
    expect(index.list()).toEqual([{ runId: 'a', project: '/q' }]);
  });

  it('fits the number of agents to the free memory, but never to zero', () => {
    const cpus = 8;
    expect(agentCapacity({ wanted: 8, inFlight: 0, freeMb: 64_000, cpus })).toBe(8);
    expect(agentCapacity({ wanted: 8, inFlight: 0, freeMb: 3_700, cpus })).toBe(3);
    expect(agentCapacity({ wanted: 8, inFlight: 3, freeMb: 1_000, cpus })).toBe(3);
    expect(agentCapacity({ wanted: 8, inFlight: 0, freeMb: 200, cpus })).toBe(1);
  });
});
