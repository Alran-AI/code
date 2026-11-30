/**
 * Thin abstraction over the PTY of one hosted session. `node-pty` is the default
 * implementation; tests inject a fake so the server logic stays platform-neutral.
 *
 * The native module is loaded once by the daemon at start-up (see
 * `createNodePtyModule`) and handed to the factory, so a broken native install
 * degrades to "session creation fails with a clear error" instead of crashing the
 * daemon before it can serve status and listing.
 */

export type HostPtyModule = {
  spawn(
    file: string,
    args: readonly string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: { [key: string]: string };
    },
  ): {
    readonly pid: number;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
    pause(): void;
    resume(): void;
    onData(listener: (data: string) => void): void;
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
  };
};

export interface HostPty {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { readonly exitCode: number; readonly signal?: number }) => void): void;
}

export interface HostPtySpawnOptions {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cols: number;
  readonly rows: number;
  readonly term?: string;
}

export type HostPtyFactory = (options: HostPtySpawnOptions) => HostPty;

const DEFAULT_TERM = 'xterm-256color';

export const NODE_PTY_UNAVAILABLE =
  'The native terminal (node-pty) is unavailable in this installation; background sessions cannot be started. Run `alran` without background sessions (ALRAN_BG_DISABLE=1) to use the in-process TUI.';

export function createNodePtyFactory(ptyModule: HostPtyModule | undefined): HostPtyFactory {
  return (options) => {
    if (!ptyModule) throw new Error(NODE_PTY_UNAVAILABLE);
    const pty = ptyModule.spawn(options.file, [...options.args], {
      name: options.term || DEFAULT_TERM,
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env as { [key: string]: string },
    });
    return {
      pid: pty.pid,
      write: (data: string) => pty.write(data),
      resize: (cols: number, rows: number) => pty.resize(Math.max(1, cols), Math.max(1, rows)),
      kill: (signal?: string) => pty.kill(signal),
      pause: () => pty.pause(),
      resume: () => pty.resume(),
      onData: (listener) => pty.onData(listener),
      onExit: (listener) =>
        pty.onExit((event) => listener({ exitCode: event.exitCode, signal: event.signal })),
    };
  };
}

/**
 * Byte ring buffer for recent session output. Reattached clients receive the tail so
 * their terminal shows a plausible screen state; the buffer is small on purpose.
 */
export class ScrollbackBuffer {
  private chunks: Buffer[] = [];
  private total = 0;

  constructor(private readonly maxBytes: number) {}

  append(data: string | Buffer): void {
    const chunk = typeof data === 'string' ? Buffer.from(data) : data;
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.total += chunk.length;
    while (this.total > this.maxBytes && this.chunks.length > 1) {
      const head = this.chunks.shift() as Buffer;
      this.total -= head.length;
    }
    if (this.chunks.length === 1 && this.chunks[0].length > this.maxBytes) {
      const keep = this.chunks[0].subarray(this.chunks[0].length - this.maxBytes);
      this.chunks = [Buffer.from(keep)];
      this.total = keep.length;
    }
  }

  snapshot(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    return this.total === this.chunks[0].length
      ? this.chunks[0]
      : Buffer.concat(this.chunks);
  }

  clear(): void {
    this.chunks = [];
    this.total = 0;
  }

  get byteLength(): number {
    return this.total;
  }
}

export const DEFAULT_SCROLLBACK_BYTES = 128 * 1024;

export interface HostedPtySessionOptions {
  readonly sessionId: string;
  readonly spawn: HostPtyFactory;
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cols: number;
  readonly rows: number;
  readonly term?: string;
  readonly scrollbackBytes?: number;
  readonly onData?: (data: Buffer) => void;
  readonly onExit?: (event: { readonly exitCode: number; readonly signal?: number }) => void;
}

export class HostedPtySession {
  readonly pty: HostPty;
  readonly sessionId: string;
  readonly scrollback: ScrollbackBuffer;
  private exitNotified = false;
  private pausedByClients = 0;

  constructor(private readonly options: HostedPtySessionOptions) {
    this.sessionId = options.sessionId;
    this.scrollback = new ScrollbackBuffer(options.scrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES);
    this.pty = options.spawn({
      file: options.file,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      cols: options.cols,
      rows: options.rows,
      ...(options.term ? { term: options.term } : {}),
    });
    this.pty.onData((data: string) => {
      this.scrollback.append(data);
      this.options.onData?.(Buffer.from(data));
    });
    this.pty.onExit((event) => {
      if (this.exitNotified) return;
      this.exitNotified = true;
      this.options.onExit?.(event);
    });
  }

  get pid(): number {
    return this.pty.pid;
  }

  write(data: string): void {
    try {
      this.pty.write(data);
    } catch {
      // A dying PTY rejects writes; the exit handler owns the cleanup.
    }
  }

  resize(cols: number, rows: number): void {
    try {
      this.pty.resize(cols, rows);
    } catch {
      // Same as write: never let a stale PTY take down the host.
    }
  }

  kill(signal?: string): void {
    try {
      this.pty.kill(signal);
    } catch {
      // Already dead.
    }
  }

  pauseForClient(): void {
    this.pausedByClients += 1;
    if (this.pausedByClients === 1) this.pty.pause();
  }

  resumeForClient(): void {
    this.pausedByClients = Math.max(0, this.pausedByClients - 1);
    if (this.pausedByClients === 0) this.pty.resume();
  }
}
