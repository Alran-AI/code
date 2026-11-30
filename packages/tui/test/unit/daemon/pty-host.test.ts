import { describe, expect, it } from 'vitest';
import {
  createNodePtyFactory,
  HostedPtySession,
  NODE_PTY_UNAVAILABLE,
  ScrollbackBuffer,
  type HostPty,
  type HostPtyModule,
} from '../../../src/daemon/pty-host.js';

interface FakePty extends HostPty {
  readonly written: string[];
  readonly resized: ReadonlyArray<{ cols: number; rows: number }>;
  readonly kills: string[];
  readonly dataListeners: ((data: string) => void)[];
  readonly exitListeners: ((event: { exitCode: number; signal?: number }) => void)[];
  paused: number;
  resumed: number;
  emit(data: string): void;
  emitExit(exitCode: number, signal?: number): void;
}

function createFakePtyModule(): HostPtyModule & { readonly ptys: FakePty[] } {
  const ptys: FakePty[] = [];
  return {
    ptys,
    spawn(_file, _args, _options) {
      const pty: FakePty = {
        pid: 4242,
        written: [],
        resized: [],
        kills: [],
        dataListeners: [],
        exitListeners: [],
        paused: 0,
        resumed: 0,
        write(data: string) {
          this.written.push(data);
        },
        resize(cols: number, rows: number) {
          this.resized.push({ cols, rows });
        },
        kill(signal?: string) {
          this.kills.push(signal ?? 'SIGTERM');
        },
        pause() {
          this.paused += 1;
        },
        resume() {
          this.resumed += 1;
        },
        onData(listener: (data: string) => void) {
          this.dataListeners.push(listener);
        },
        onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
          this.exitListeners.push(listener);
        },
        emit(data: string) {
          this.dataListeners.forEach((listener) => listener(data));
        },
        emitExit(exitCode: number, signal?: number) {
          this.exitListeners.forEach((listener) => listener({ exitCode, signal }));
        },
      };
      ptys.push(pty);
      return pty;
    },
  };
}

describe('ScrollbackBuffer', () => {
  it('keeps appended output in order', () => {
    const buffer = new ScrollbackBuffer(1024);
    buffer.append('hello ');
    buffer.append('world');
    expect(buffer.snapshot().toString()).toBe('hello world');
    expect(buffer.byteLength).toBe(11);
  });

  it('keeps the tail when the buffer overflows', () => {
    const buffer = new ScrollbackBuffer(8);
    buffer.append('abcdefghij');
    expect(buffer.snapshot().toString()).toBe('cdefghij');
  });

  it('drops oldest chunks and trims a single oversized chunk to the cap', () => {
    const buffer = new ScrollbackBuffer(10);
    buffer.append('12345');
    buffer.append('67890');
    expect(buffer.byteLength).toBe(10);
    buffer.append('67890123456789');
    // The small leading chunk is dropped first, then the remaining chunk is
    // trimmed to the newest ten bytes.
    expect(buffer.snapshot().toString()).toBe('0123456789');
    expect(buffer.byteLength).toBe(10);
  });

  it('clears', () => {
    const buffer = new ScrollbackBuffer(16);
    buffer.append('x');
    buffer.clear();
    expect(buffer.byteLength).toBe(0);
    expect(buffer.snapshot().length).toBe(0);
  });
});

describe('createNodePtyFactory', () => {
  it('fails with a clear error when node-pty is unavailable', () => {
    const factory = createNodePtyFactory(undefined);
    expect(() =>
      factory({ file: 'x', args: [], cwd: '/tmp', env: {}, cols: 80, rows: 24 }),
    ).toThrowError(NODE_PTY_UNAVAILABLE);
  });

  it('wraps the node-pty module', () => {
    const module = createFakePtyModule();
    const pty = createNodePtyFactory(module)({
      file: 'x',
      args: [],
      cwd: '/tmp',
      env: {},
      cols: 2,
      rows: 3,
    });
    pty.write('in');
    pty.resize(0, -1);
    pty.kill('SIGKILL');
    const fake = module.ptys.at(-1);
    expect(fake?.written).toEqual(['in']);
    expect(fake?.resized).toEqual([{ cols: 1, rows: 1 }]);
    expect(fake?.kills).toEqual(['SIGKILL']);
  });
});

describe('HostedPtySession', () => {
  it('captures output into the scrollback and forwards it to the relay', () => {
    const module = createFakePtyModule();
    const relay: Buffer[] = [];
    const session = new HostedPtySession({
      sessionId: 's1',
      spawn: createNodePtyFactory(module),
      file: 'x',
      args: [],
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
      scrollbackBytes: 64,
      onData: (data) => relay.push(data),
    });
    module.ptys.at(-1)?.emit('output');
    expect(session.scrollback.snapshot().toString()).toBe('output');
    expect(Buffer.concat(relay).toString()).toBe('output');
  });

  it('forwards writes and resizes to the PTY', () => {
    const module = createFakePtyModule();
    const session = new HostedPtySession({
      sessionId: 's1',
      spawn: createNodePtyFactory(module),
      file: 'x',
      args: [],
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
    });
    session.write('press');
    session.resize(120, 40);
    const fake = module.ptys.at(-1);
    expect(fake?.written).toEqual(['press']);
    expect(fake?.resized).toEqual([{ cols: 120, rows: 40 }]);
  });

  it('balances client pauses before resuming the PTY', () => {
    const module = createFakePtyModule();
    const session = new HostedPtySession({
      sessionId: 's1',
      spawn: createNodePtyFactory(module),
      file: 'x',
      args: [],
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
    });
    session.pauseForClient();
    session.pauseForClient();
    const fake = module.ptys.at(-1);
    expect(fake?.paused).toBe(1);
    session.resumeForClient();
    expect(fake?.resumed).toBe(0);
    session.resumeForClient();
    expect(fake?.resumed).toBe(1);
  });

  it('notifies exit exactly once', () => {
    const module = createFakePtyModule();
    const exits: Array<{ exitCode: number }> = [];
    const session = new HostedPtySession({
      sessionId: 's1',
      spawn: createNodePtyFactory(module),
      file: 'x',
      args: [],
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
      onExit: (event) => exits.push(event),
    });
    module.ptys.at(-1)?.emitExit(0);
    module.ptys.at(-1)?.emitExit(0);
    expect(exits).toEqual([{ exitCode: 0 }]);
    expect(session.pid).toBe(4242);
  });
});
