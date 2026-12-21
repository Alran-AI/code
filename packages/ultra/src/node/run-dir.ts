/** Where a run keeps its files, and the index of runs on this machine. */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface RunDir {
  readonly root: string;
  readonly events: string;
  readonly lease: string;
  readonly inbox: string;
  readonly effects: string;
  readonly contract: string;
  readonly supervisorLog: string;
}

export function runDir(project: string, runId: string): RunDir {
  if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(runId)) throw new Error(`invalid run id "${runId}"`);
  const root = path.join(project, '.alran', 'ultra', runId);
  return {
    root,
    events: path.join(root, 'events.jsonl'),
    lease: path.join(root, 'lease.json'),
    inbox: path.join(root, 'inbox'),
    effects: path.join(root, 'effects'),
    contract: path.join(root, 'contract.md'),
    supervisorLog: path.join(root, 'supervisor.log'),
  };
}

/** Machine-wide Ultra files. Workspaces live here and not inside the project, so
 *  that tools in a workspace can never find the project's own files by walking up. */
export function ultraHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.ALRAN_DATA_DIR?.trim() || path.join(homedir(), '.alran'), 'ultra');
}

/** Writes a file so that a reader sees the old content or the new, never half of it. */
export function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, file);
}

export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** A readable file name for any key; the hash keeps different keys apart. */
export function fileNameFor(key: string): string {
  const readable = key.replace(/[^a-z0-9._-]+/giu, '-').slice(0, 60);
  return readable === key
    ? key
    : `${readable}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
}

export interface KnownRun {
  readonly runId: string;
  readonly project: string;
}

/** Runs on this machine, so that a reboot or `status` finds them from anywhere. */
export class RunIndex {
  private readonly dir: string;

  constructor(home: string = ultraHome()) {
    this.dir = path.join(home, 'runs');
  }

  add(run: KnownRun): void {
    writeAtomic(path.join(this.dir, `${run.runId}.json`), JSON.stringify(run));
  }

  remove(runId: string): void {
    rmSync(path.join(this.dir, `${runId}.json`), { force: true });
  }

  list(): readonly KnownRun[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => readJson(path.join(this.dir, name)) as KnownRun | undefined)
      .filter((run): run is KnownRun => typeof run?.runId === 'string' && typeof run.project === 'string');
  }
}
