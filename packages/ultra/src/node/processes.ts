/**
 * Processes that outlive the supervisor.
 *
 * Each command runs in a session of its own under a tiny shell wrapper that
 * writes the pid before and the exit code after the command, by rename. A
 * supervisor that comes back later finds the result, or the living process, or
 * the certainty that there is neither.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CommandResult, CommandSpec } from '../engine/index.js';
import { fileNameFor } from './run-dir.js';

const WRAPPER = [
  'echo $$ > "$0/pid.tmp" && mv "$0/pid.tmp" "$0/pid"',
  '"$@" < "$0/stdin" > "$0/stdout" 2> "$0/stderr"',
  'echo $? > "$0/exit.tmp" && mv "$0/exit.tmp" "$0/exit"',
].join('\n');

const GRACE_MS = 5_000;
const POLL_MS = 200;

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The command line of a process, to tell a process from a later one with its pid. */
export function commandLineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ');
  } catch {
    if (process.platform === 'linux') return '';
    return spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';
  }
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class Processes {
  /** `dir` receives one directory per command, with its full output. */
  constructor(private readonly dir: string) {}

  private dirFor(name: string): string {
    return path.join(this.dir, fileNameFor(name));
  }

  async start(spec: CommandSpec & { readonly cwd: string }): Promise<CommandResult> {
    const dir = this.dirFor(spec.name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'stdin'), spec.stdin ?? '');
    const child = spawn('/bin/sh', ['-c', WRAPPER, dir, ...spec.argv], {
      cwd: spec.cwd,
      env: spec.env as NodeJS.ProcessEnv,
      detached: true,
      stdio: 'ignore',
    });
    const spawned = await new Promise<Error | undefined>((resolve) => {
      child.once('error', resolve);
      child.once('spawn', () => resolve(undefined));
    });
    if (spawned) throw new Error(`cannot start ${spec.argv[0] ?? 'command'}: ${spawned.message}`);
    child.unref();
    // Our own child is judged by its exit event. Its command line in /proc is
    // still empty for a moment after the spawn and would make it look dead.
    const running = (): boolean => child.exitCode === null && child.signalCode === null;
    return this.follow(dir, spec, child.pid!, running);
  }

  /** `undefined` when the command never started or died without a result. */
  async reattach(spec: CommandSpec): Promise<CommandResult | undefined> {
    const dir = this.dirFor(spec.name);
    if (!existsSync(dir)) return undefined;
    // The supervisor may have died between the spawn and the wrapper's first line.
    for (let waited = 0; waited < 1_000 && !this.pidOf(dir); waited += 50) await pause(50);
    const pid = this.pidOf(dir);
    if (!pid) return undefined;
    const result = await this.follow(dir, spec, pid, () => processAlive(pid) && commandLineOf(pid).includes(dir));
    // Neither a result nor a reason: a reboot or a foreign kill.
    return result.code === null && !result.timedOut && !result.cancelled ? undefined : result;
  }

  private pidOf(dir: string): number | undefined {
    try {
      return Number(readFileSync(path.join(dir, 'pid'), 'utf8')) || undefined;
    } catch {
      return undefined;
    }
  }

  private async follow(
    dir: string,
    spec: CommandSpec,
    pid: number,
    running: () => boolean,
  ): Promise<CommandResult> {
    const startedAt = statSync(path.join(dir, 'stdin')).mtimeMs;
    const exit = path.join(dir, 'exit');
    let killedAt: number | undefined;
    let timedOut = false;
    let cancelled = false;
    for (;;) {
      // Looked at before the exit file: a process that is gone now has written it.
      const alive = running();
      if (existsSync(exit) || !alive) {
        const known = existsSync(exit);
        // Nothing the command left in the background may outlive it. The pid is
        // free for reuse only once the group is empty, so a living process with
        // another command line means that there is no group of ours any more.
        const now = processAlive(pid) ? commandLineOf(pid) : '';
        if (now === '' || now.includes(dir)) signalGroup(pid, 'SIGKILL');
        return {
          code: known && killedAt === undefined ? Number(readFileSync(exit, 'utf8')) : null,
          timedOut,
          cancelled,
          stdoutPath: path.join(dir, 'stdout'),
          stderrPath: path.join(dir, 'stderr'),
          durationMs: Date.now() - startedAt,
        };
      }
      if (killedAt === undefined) {
        cancelled = spec.signal?.aborted ?? false;
        timedOut = !cancelled && Date.now() - startedAt > spec.timeoutMs;
        if (cancelled || timedOut) {
          killedAt = Date.now();
          signalGroup(pid, 'SIGTERM');
        }
      } else if (Date.now() - killedAt > GRACE_MS) {
        signalGroup(pid, 'SIGKILL');
      }
      await pause(POLL_MS);
    }
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** The end of a file, which is where commands say what went wrong. */
export function readTail(file: string, maxBytes = 16_384): string {
  try {
    const content = readFileSync(file);
    return content.subarray(Math.max(0, content.length - maxBytes)).toString('utf8');
  } catch {
    return '';
  }
}
