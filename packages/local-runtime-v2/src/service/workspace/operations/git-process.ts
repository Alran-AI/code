import { execFile as execFileCallback, spawn, type ExecFileException } from 'node:child_process';
import { resolve } from 'node:path';

import { WorkspaceGitCommandError } from '../contracts.js';

const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Flags prepended to every git invocation. `color.ui=never` /
 * `color.diff=never` are load-bearing: a repo/user config of
 * `color.ui=always` (or `color.diff=always`) otherwise injects ANSI escapes
 * into diff/status output that downstream parsing renders as empty
 * ("No diff content"). No caller of this helper needs color — all output is
 * parsed programmatically (diff, status, ls-files, log, show, branch, …) —
 * so forcing it off centrally is harmless for non-diff operations too.
 */
const GIT_BASE_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'color.ui=never',
  '-c',
  'color.diff=never',
  '--no-optional-locks',
] as const;

/**
 * Ceiling for interactive-path git calls (quit / resume / worktree). A hung
 * git must never hang the session: the child is sent SIGTERM at this bound
 * and SIGKILL after {@link GIT_KILL_GRACE_MS} if it still has not exited.
 */
export const DEFAULT_GIT_TIMEOUT_MS = 60_000;
/** Ceiling for network git (clone / fetch / ls-remote / checkout of remote). */
export const DEFAULT_GIT_NETWORK_TIMEOUT_MS = 120_000;
/** Grace between SIGTERM and SIGKILL once a git call exceeds its ceiling. */
export const GIT_KILL_GRACE_MS = 2_000;

/** Typed timeout failure raised by {@link git} / {@link gitStream}. */
export class GitTimeoutError extends Error {
  override readonly name = 'GitTimeoutError';
  readonly code = 'GIT_TIMEOUT' as const;

  constructor(readonly ms: number) {
    super(`Git operation timed out after ${ms}ms`);
  }
}

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitRunOptions {
  signal?: AbortSignal;
  /** Ceiling in ms. Defaults to {@link DEFAULT_GIT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

export interface GitStreamOptions {
  signal?: AbortSignal;
  onStdout: (chunk: string) => void;
  maxStderrBytes?: number;
  /** Ceiling in ms. Defaults to {@link DEFAULT_GIT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_GIT_TIMEOUT_MS;
}

/** SIGTERM now, SIGKILL after the grace window if the child ignores it. */
function killWithGrace(child: { kill(signal?: NodeJS.Signals): boolean }): void {
  try {
    child.kill('SIGTERM');
  } catch {
    // Child may already be gone.
  }
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Child may already be gone.
    }
  }, GIT_KILL_GRACE_MS);
  timer.unref?.();
}

export async function git(
  args: string[],
  workspace: string,
  options: GitRunOptions = {},
): Promise<GitRunResult> {
  if (options.signal?.aborted) throw abortError();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  let timedOut = false;
  // Callback form (not promisify) so the watchdog can reach the child and
  // escalate SIGTERM -> SIGKILL after the grace window. execFile's own
  // `timeout`/`killSignal` sends a single signal and would leave a
  // SIGTERM-ignoring git hanging the promise forever.
  const run = (args: string[]) =>
    new Promise<{ stdout: string; stderr: string }>((resolvePromise, reject) => {
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const child = execFileCallback(
        'git',
        [...GIT_BASE_ARGS, ...args],
        {
          cwd: resolve(workspace),
          encoding: 'utf-8',
          env: gitEnv(),
          maxBuffer: GIT_MAX_BUFFER,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (error, stdout, stderr) => {
          if (watchdog) clearTimeout(watchdog);
          if (timedOut) {
            reject(new GitTimeoutError(timeoutMs));
          } else if (error) {
            reject(Object.assign(error, { stdout, stderr }));
          } else {
            resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          }
        },
      );
      watchdog = setTimeout(() => {
        timedOut = true;
        killWithGrace(child);
        // Reject now: the caller must not wait out a SIGTERM grace period
        // inside a wedged child. The child is still escalated to SIGKILL.
        reject(new GitTimeoutError(timeoutMs));
      }, timeoutMs);
      watchdog.unref?.();
    });
  try {
    const result = await run(args);
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (isAbortFailure(error, options.signal)) {
      throw abortError();
    }
    if (timedOut || isTimeoutFailure(error)) {
      throw error instanceof GitTimeoutError ? error : new GitTimeoutError(timeoutMs);
    }
    const err = error as ExecFileException & { stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: bufferToString(err.stdout),
      stderr: bufferToString(err.stderr) || err.message,
    };
  }
}

/**
 * Runs Git without buffering stdout. Review search and untracked enumeration
 * use this path so repository-sized output never crosses execFile.maxBuffer.
 */
export async function gitStream(
  args: string[],
  workspace: string,
  options: GitStreamOptions,
): Promise<Omit<GitRunResult, 'stdout'>> {
  if (options.signal?.aborted) throw abortError();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', [...GIT_BASE_ARGS, ...args], {
      cwd: resolve(workspace),
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const watchdog = setTimeout(() => {
      killWithGrace(child);
      // Reject now; the child is still escalated to SIGKILL after grace.
      finishError(new GitTimeoutError(timeoutMs));
    }, timeoutMs);
    watchdog.unref?.();
    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();
    const stderrLimit = options.maxStderrBytes ?? 64 * 1024;
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(watchdog);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finishError = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      child.kill();
      finishError(abortError());
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      const text = stdoutDecoder.decode(chunk, { stream: true });
      if (text) options.onStdout(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length >= stderrLimit) return;
      stderr += stderrDecoder.decode(chunk, { stream: true });
      if (stderr.length > stderrLimit) stderr = stderr.slice(0, stderrLimit);
    });
    child.on('error', finishError);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const tail = stdoutDecoder.decode();
      if (tail) options.onStdout(tail);
      stderr += stderrDecoder.decode();
      resolvePromise({ code: code ?? 1, stderr });
    });
  });
}

export function requireGitSuccess(
  result: GitRunResult,
  operation: 'diff' | 'ls-files',
): GitRunResult {
  if (result.code !== 0) {
    throw new WorkspaceGitCommandError(
      operation,
      result.code,
      (result.stderr || result.stdout).trim(),
    );
  }
  return result;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

function abortError(): Error {
  const error = new Error('Git operation aborted');
  error.name = 'AbortError';
  return error;
}

function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

function isTimeoutFailure(error: unknown): boolean {
  if (error instanceof GitTimeoutError) return true;
  const err = error as { code?: unknown; killed?: unknown } | null;
  return err?.code === 'ETIMEDOUT';
}

function bufferToString(value: string | Buffer | undefined): string {
  return Buffer.isBuffer(value) ? value.toString('utf-8') : String(value ?? '');
}
