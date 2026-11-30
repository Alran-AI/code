import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  runSessionRelay,
  type SessionRelayOutput,
  type SessionRelayResult,
  type SessionRelayTerminal,
} from '../../../src/session-relay/relay.js';
import { sessionHostSocketPath } from '../../../src/daemon/paths.js';

/**
 * A minimal fake session host: answers the control protocol and speaks the
 * attach protocol (JSON ack line, then raw bytes).
 */
class FakeSessionHost {
  readonly socketPath: string;
  private server: net.Server | undefined;
  readonly controlOps: Record<string, unknown>[] = [];
  readonly attachInput: string[] = [];
  attachSockets: net.Socket[] = [];

  constructor(private readonly dataDir: string) {
    this.socketPath = sessionHostSocketPath(dataDir);
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      server.once('error', reject);
      mkdirSync(path.dirname(this.socketPath), { recursive: true });
      server.listen(this.socketPath, () => {
        this.server = server;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.attachSockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve());
    });
  }

  writeToAttach(data: string): void {
    const payload = Buffer.from(data);
    this.attachSockets.forEach((socket) => {
      if (!socket.destroyed) socket.write(payload);
    });
  }

  closeAttach(): void {
    this.attachSockets.forEach((socket) => socket.end());
  }

  private onConnection(socket: net.Socket): void {
    let headerSeen = false;
    let lineBuffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (headerSeen) return;
      lineBuffer += chunk;
      const newline = lineBuffer.indexOf('\n');
      if (newline < 0) return;
      headerSeen = true;
      let header: Record<string, unknown>;
      try {
        header = JSON.parse(lineBuffer.slice(0, newline)) as Record<string, unknown>;
      } catch {
        socket.end();
        return;
      }
      if (header.op === 'hello') {
        socket.write(
          `${JSON.stringify({
            id: 0,
            op: 'hello',
            ok: true,
            daemon: { version: 'fake', pid: 1, startedAt: 0, platform: 'linux' },
            protocol: 1,
          })}\n`,
        );
        socket.on('data', (line: string) => {
          lineBuffer = line;
          let newlineIndex: number;
          while ((newlineIndex = lineBuffer.indexOf('\n')) >= 0) {
            const requestLine = lineBuffer.slice(0, newlineIndex);
            lineBuffer = lineBuffer.slice(newlineIndex + 1);
            if (!requestLine.trim()) continue;
            try {
              const request = JSON.parse(requestLine) as Record<string, unknown>;
              this.controlOps.push(request);
              socket.write(`${JSON.stringify({ id: request.id, ok: true, op: request.op })}\n`);
            } catch {
              /* ignore malformed control lines */
            }
          }
        });
        return;
      }
      if (header.op === 'attach') {
        socket.write(`${JSON.stringify({ ok: true, sessionId: 'fake-session' })}\n`);
        socket.setEncoding(null);
        this.attachSockets.push(socket);
        socket.on('data', (attachChunk: Buffer) => {
          this.attachInput.push(attachChunk.toString('utf8'));
        });
        return;
      }
      socket.end();
    });
    socket.on('error', () => undefined);
  }
}

interface FakeTerminal extends SessionRelayTerminal {
  rawMode?: boolean;
  columns: number;
  rows: number;
  readonly written: Buffer[];
  emitInput(data: string): void;
}

function createFakeTerminal(): FakeTerminal {
  const dataListeners: Array<(chunk: Buffer | string) => void> = [];
  const closeListeners: Array<() => void> = [];
  const terminal: FakeTerminal = {
    columns: 80,
    rows: 24,
    written: [],
    setRawMode(mode: boolean) {
      terminal.rawMode = mode;
      return true;
    },
    resume() {
      /* nothing to resume in the fake */
    },
    on(event, listener) {
      if (event === 'data') dataListeners.push(listener);
      else closeListeners.push(listener);
      return undefined;
    },
    off(event, listener) {
      const list = event === 'data' ? dataListeners : closeListeners;
      const index = list.indexOf(listener as never);
      if (index >= 0) list.splice(index, 1);
    },
    emitInput(data: string) {
      dataListeners.forEach((listener) => listener(data));
    },
  };
  return terminal;
}

interface RelayRun {
  fake: FakeSessionHost;
  terminal: FakeTerminal;
  result: Promise<SessionRelayResult>;
  exitCode: { value: number | undefined };
  dataDir: string;
}

async function startRelay(): Promise<RelayRun> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'alran-bg-relay-'));
  const fake = new FakeSessionHost(dataDir);
  await fake.start();
  const terminal = createFakeTerminal();
  const stdout: SessionRelayOutput = {
    write: (data: Buffer | string) => {
      terminal.written.push(Buffer.from(data));
      return true;
    },
  };
  const exitCode: { value: number | undefined } = { value: undefined };
  const result = runSessionRelay({
    dataDir,
    version: 'test',
    create: { cwd: dataDir, args: [] },
    stdin: terminal,
    stdout,
    exit: (code) => {
      exitCode.value = code;
    },
  });
  return { fake, terminal, result, exitCode, dataDir };
}

/** Wait until the relay attached and wired its terminal, then settle a tick. */
async function waitForAttached(run: RelayRun): Promise<void> {
  for (let waited = 0; waited < 200 && run.fake.attachSockets.length === 0; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
}

async function finishRun(run: RelayRun): Promise<SessionRelayResult> {
  const outcome = await run.result;
  await run.fake.stop();
  rmSync(run.dataDir, { recursive: true, force: true });
  return outcome;
}

describe('session relay', () => {
  it('forwards terminal input to the host and host output to the terminal', async () => {
    const run = await startRelay();
    await waitForAttached(run);
    run.fake.writeToAttach('WELCOME');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(Buffer.concat(run.terminal.written).toString()).toContain('WELCOME');

    run.terminal.emitInput('hello there');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run.fake.attachInput.join('')).toContain('hello there');

    run.fake.closeAttach();
    const outcome = await finishRun(run);
    expect(outcome).toMatchObject({ exitCode: 0, ended: true });
  });

  it('ctrl+c detaches instead of forwarding and exits cleanly', async () => {
    const run = await startRelay();
    await waitForAttached(run);
    run.terminal.emitInput('\x03');
    const outcome = await finishRun(run);
    expect(outcome).toMatchObject({ exitCode: 0, detached: true, sessionId: 'fake-session' });
    expect(run.exitCode.value).toBe(0);
    expect(run.fake.attachInput.join('')).not.toContain('\x03');
    expect(run.fake.controlOps.some((op) => op.op === 'detach')).toBe(true);
    expect(run.terminal.rawMode).toBe(false);
  });

  it('ctrl+b d detaches; a stray ctrl+b followed by another key is forwarded', async () => {
    const run = await startRelay();
    await waitForAttached(run);
    run.terminal.emitInput('\x02x');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run.fake.attachInput.join('')).toContain('\x02x');
    run.terminal.emitInput('\x02d');
    const outcome = await finishRun(run);
    expect(outcome).toMatchObject({ exitCode: 0, detached: true });
  });

  it('ends cleanly when the host closes the session', async () => {
    const run = await startRelay();
    await waitForAttached(run);
    run.fake.closeAttach();
    const outcome = await finishRun(run);
    expect(outcome).toMatchObject({ exitCode: 0, ended: true, sessionId: 'fake-session' });
  });

  it('sends a resize op when the terminal resizes', async () => {
    const run = await startRelay();
    await waitForAttached(run);
    run.terminal.columns = 132;
    run.terminal.rows = 50;
    process.emit('SIGWINCH');
    for (let waited = 0; waited < 200 && !run.fake.controlOps.some((op) => op.op === 'resize'); waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(run.fake.controlOps.find((op) => op.op === 'resize')).toMatchObject({ cols: 132, rows: 50 });
    run.fake.closeAttach();
    const outcome = await finishRun(run);
    expect(outcome).toMatchObject({ exitCode: 0, ended: true });
  });
});
