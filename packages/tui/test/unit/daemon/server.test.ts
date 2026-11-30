import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openControlConnection, type SessionHostControlClient } from '../../../src/daemon/client.js';
import { createSessionHostServer, type SessionHostServer } from '../../../src/daemon/server.js';
import type { HostPtyModule } from '../../../src/daemon/pty-host.js';
import { readSessionHostState } from '../../../src/daemon/registry.js';
import { sessionHostSocketPath } from '../../../src/daemon/paths.js';

interface FakePty {
  readonly written: string[];
  readonly resized: ReadonlyArray<{ cols: number; rows: number }>;
  readonly kills: string[];
  emit(data: string): void;
  emitExit(exitCode: number, signal?: number): void;
}

function createFakePtyModule() {
  const ptys: FakePty[] = [];
  const module: HostPtyModule = {
    spawn() {
      const listeners = { data: [] as Array<(data: string) => void>, exit: [] as Array<(e: { exitCode: number; signal?: number }) => void> };
      const pty: FakePty & {
        readonly pid: number;
        write(data: string): void;
        resize(cols: number, rows: number): void;
        kill(signal?: string): void;
        pause(): void;
        resume(): void;
        onData(l: (data: string) => void): void;
        onExit(l: (e: { exitCode: number; signal?: number }) => void): void;
      } = {
        pid: 77777,
        written: [],
        resized: [],
        kills: [],
        write(data: string) {
          pty.written.push(data);
        },
        resize(cols: number, rows: number) {
          pty.resized.push({ cols, rows });
        },
        kill(signal?: string) {
          pty.kills.push(signal ?? 'SIGTERM');
          setImmediate(() => pty.emitExit(0, 15));
        },
        pause() {
          /* the fake pty does not buffer */
        },
        resume() {
          /* the fake pty does not buffer */
        },
        onData(l: (data: string) => void) {
          listeners.data.push(l);
        },
        onExit(l: (e: { exitCode: number; signal?: number }) => void) {
          listeners.exit.push(l);
        },
        emit(data: string) {
          listeners.data.forEach((l) => l(data));
        },
        emitExit(exitCode: number, signal?: number) {
          listeners.exit.forEach((l) => l({ exitCode, signal }));
        },
      };
      ptys.push(pty);
      return pty;
    },
  };
  return { module, ptys };
}

async function poll(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for relay data');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class RelayClient {
  raw = Buffer.alloc(0);
  ended = false;
  constructor(readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.raw = Buffer.concat([this.raw, chunk]);
    });
    socket.on('end', () => {
      this.ended = true;
    });
    socket.on('close', () => {
      this.ended = true;
    });
  }
  /** Consume the JSON acknowledgement line; returns undefined while incomplete. */
  takeAck(): { ok: boolean; sessionId?: string; label?: string } | undefined {
    const newline = this.raw.indexOf(0x0a);
    if (newline < 0) return undefined;
    const line = this.raw.subarray(0, newline).toString('utf8');
    this.raw = this.raw.subarray(newline + 1);
    return JSON.parse(line) as { ok: boolean; sessionId?: string; label?: string };
  }
  text(): string {
    return this.raw.toString('utf8');
  }
  waitForText(expected: string): Promise<void> {
    return poll(() => this.raw.includes(expected));
  }
  waitForEnd(): Promise<void> {
    return poll(() => this.ended);
  }
}

async function openRelay(socketPath: string, header: Record<string, unknown>): Promise<{ ack: { ok: boolean; sessionId?: string }; client: RelayClient }> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const candidate = net.connect(socketPath);
    candidate.once('connect', () => resolve(candidate));
    candidate.once('error', reject);
  });
  const client = new RelayClient(socket);
  socket.write(`${JSON.stringify(header)}\n`);
  await poll(() => client.raw.includes(0x0a));
  const ack = client.takeAck();
  if (!ack?.ok) throw new Error(`attach failed: ${JSON.stringify(ack)}`);
  return { ack, client };
}

describe('session host server', () => {
  let dataDir: string;
  let socketPath: string;
  let server: SessionHostServer;
  let fake: ReturnType<typeof createFakePtyModule>;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-bg-server-'));
    fake = createFakePtyModule();
    server = createSessionHostServer({
      dataDir,
      version: 'test',
      spawnCommand: { execPath: 'node', cliEntry: 'alran' },
      ptyModule: fake.module,
      heartbeatMs: 3_600_000,
      stopGraceMs: 500,
    });
    socketPath = server.socketPath;
    await server.start();
  });

  afterAll(async () => {
    await server.stop().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('serves hello, ping, and status over the unix socket', async () => {
    const client = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const ping = await client.request('ping');
    expect(ping.ok).toBe(true);
    const status = await client.request('status');
    expect(status.ok).toBe(true);
    expect(status.state).toMatchObject({ pid: process.pid, version: 'test', platform: process.platform });
    client.close();
  });

  it('relays a created session: acknowledgement, output fan-out, input forwarding', async () => {
    const { ack, client } = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-output',
      cols: 100,
      rows: 30,
      create: { cwd: dataDir, args: ['--session', 'test'], label: 'output session' },
    });
    const sessionId = ack.sessionId;
    expect(sessionId).toMatch(/^[0-9a-f]{8}$/);

    fake.ptys.at(-1)?.emit('hello from pty');
    await client.waitForText('hello from pty');

    client.socket.write('typed input');
    await poll(() => (fake.ptys.at(-1)?.written ?? []).includes('typed input'));
    expect(client.text()).toContain('hello from pty');
  });

  it('fans output out to every attached relay', async () => {
    const control = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const list = await control.request('list');
    const running = list.sessions?.filter((s) => s.status === 'running');
    expect(running).toHaveLength(1);
    const sessionId = running?.[0]?.id;
    expect(sessionId).toBeTruthy();
    expect(running?.[0]?.clients).toBe(1);
    expect(running?.[0]?.label).toBe('output session');

    const second = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-second',
      cols: 80,
      rows: 24,
      sessionId: sessionId as string,
    });
    expect(second.ack.sessionId).toBe(sessionId);
    control.close();

    const relay = fake.ptys[0];
    relay.emit('fanout line');
    await second.client.waitForText('fanout line');
  });

  it('relabels a session', async () => {
    const control = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const list = await control.request('list');
    const sessionId = list.sessions?.find((s) => s.status === 'running')?.id;
    expect(sessionId).toBeTruthy();
    const labeled = await control.request('label', { sessionId: sessionId as string, label: 'renamed' });
    expect(labeled.ok).toBe(true);
    const after = await control.request('list');
    expect(after.sessions?.find((s) => s.id === sessionId)?.label).toBe('renamed');
    control.close();
  });

  it('switches a relay to another session and replays its scrollback', async () => {
    const { ack: sourceAck, client: sourceRelay } = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-switch-source',
      cols: 100,
      rows: 30,
      create: { cwd: dataDir, args: ['--session', 'source'], label: 'switch source' },
    });
    const { ack: targetAck, client: targetRelay } = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-switch-target',
      cols: 80,
      rows: 24,
      create: { cwd: dataDir, args: ['--session', 'target'], label: 'switch target' },
    });
    fake.ptys.at(-1)?.emit('from target');
    await targetRelay.waitForText('from target');

    // The source relay switches via fromSessionId (the same path the TUI /bg uses).
    const control = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const switched = await control.request('switch', {
      fromSessionId: sourceAck.sessionId,
      sessionId: targetAck.sessionId,
    });
    expect(switched).toMatchObject({ ok: true, sessionId: targetAck.sessionId });
    control.close();

    // The source relay socket now receives the target's scrollback, raw.
    await sourceRelay.waitForText('from target');

    // Live output reaches every relay of the target, including the switched one.
    fake.ptys.at(-1)?.emit('after switch');
    await sourceRelay.waitForText('after switch');
    await targetRelay.waitForText('after switch');

    const listControl = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const list = await listControl.request('list');
    const source = (list.sessions ?? []).find((s) => s.id === sourceAck.sessionId);
    const target = (list.sessions ?? []).find((s) => s.id === targetAck.sessionId);
    // The source session kept running but lost its relay; the target now has two.
    expect(source).toMatchObject({ status: 'running', clients: 0 });
    expect(target).toMatchObject({ status: 'running', clients: 2 });
    listControl.close();
  });

  it('the detach op unbinds a relay without stopping the session', async () => {
    const { ack, client } = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-detach',
      cols: 80,
      rows: 24,
      create: { cwd: dataDir, args: ['--session', 'detach-me'] },
    });
    const control = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const reply = await control.request('detach', { clientId: 'relay-detach' });
    expect(reply.ok).toBe(true);
    await client.waitForEnd();

    const list = await control.request('list');
    const session = list.sessions?.find((s) => s.id === ack.sessionId);
    expect(session?.status).toBe('running');
    expect(session?.clients).toBe(0);
    control.close();
  });

  it('stops a session and detaches its relays', async () => {
    const { ack, client } = await openRelay(socketPath, {
      op: 'attach',
      clientId: 'relay-stop',
      cols: 80,
      rows: 24,
      create: { cwd: dataDir, args: ['--session', 'stop-me'] },
    });
    const control = await openControlConnection({ socketPath, timeoutMs: 3000 });
    const reply = await control.request('stop', { sessionId: ack.sessionId as string });
    expect(reply.ok).toBe(true);
    await client.waitForEnd();
    const list = await control.request('list');
    const session = list.sessions?.find((s) => s.id === ack.sessionId);
    expect(session?.status).toBe('stopped');
    expect(fake.ptys.at(-1)?.kills).toContain('SIGTERM');
    control.close();
  });

  it('persists state readable by alran sessions while the host is up', () => {
    const state = readSessionHostState(dataDir);
    expect(state?.pid).toBe(process.pid);
    expect(state?.sessions.length).toBeGreaterThan(0);
  });

  it('stop() terminates sessions and refuses new connections', async () => {
    await server.stop();
    const probe = net.connect(socketPath);
    const outcome = await new Promise<string>((resolve) => {
      probe.once('connect', () => resolve('connected'));
      probe.once('error', () => resolve('refused'));
    });
    probe.destroy();
    expect(outcome).toBe('refused');
    expect(server.runningSessionIds()).toHaveLength(0);
  });
});
