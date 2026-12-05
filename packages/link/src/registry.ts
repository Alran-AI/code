/**
 * The Link registry: one entry file per live session under
 * `<dataDir>/v2/link/sessions/`.
 *
 * Security model:
 * - the root directory is 0700 and its owner must be the current user;
 * - entry files are 0600, written atomically (temp + rename);
 * - symlinks at the entry or socket path are refused;
 * - a path owned by another user is refused, never followed.
 *
 * Stale detection: an entry is stale when its pid is dead, or when the pid
 * is alive but its socket file has disappeared (crash without cleanup).
 * The filesystem and the pid probe are injected so the whole store is
 * unit-testable without real processes.
 */

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import type { LinkSessionEntry } from './types.js';

export interface LinkRegistryFs {
  mkdir(path: string, mode: number): void;
  stat(path: string): LinkStat;
  read(path: string): string;
  writeAtomic(path: string, data: string, mode: number): void;
  append(path: string, data: string, mode: number): void;
  remove(path: string): void;
  listDir(path: string): string[];
  pidAlive(pid: number): boolean;
  uid(): number | undefined;
}

export interface LinkStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isSocket(): boolean;
  uid?: number;
}

export function nodeLinkRegistryFs(): LinkRegistryFs {
  return {
    mkdir(dirPath: string, mode: number): void {
      mkdirSync(dirPath, { mode, recursive: true });
    },
    stat(targetPath: string): LinkStat {
      const st = statSync(targetPath);
      return {
        isFile: () => st.isFile(),
        isDirectory: () => st.isDirectory(),
        isSymbolicLink: () => st.isSymbolicLink(),
        isSocket: () => st.isSocket(),
        uid: st.uid,
      };
    },
    read(targetPath: string): string {
      return readFileSync(targetPath, 'utf8');
    },
    writeAtomic(targetPath: string, data: string, mode: number): void {
      const dir = path.dirname(targetPath);
      const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      writeFileSync(tmp, data, { mode });
      renameSync(tmp, targetPath);
    },
    append(targetPath: string, data: string, mode: number): void {
      try {
        appendFileSync(targetPath, data, { mode });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        writeFileSync(targetPath, data, { mode });
      }
    },
    remove(targetPath: string): void {
      try {
        unlinkSync(targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    listDir(dirPath: string): string[] {
      return readdirSync(dirPath);
    },
    pidAlive(pid: number): boolean {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    uid(): number | undefined {
      try {
        return process.getuid?.();
      } catch {
        return undefined;
      }
    },
  };
}

const SOCKET_SUFFIX = '.sock';
const ENTRY_SUFFIX = '.json';

export class LinkRegistry {
  readonly sessionsDir: string;

  constructor(
    readonly root: string,
    private readonly fs: LinkRegistryFs = nodeLinkRegistryFs(),
    private readonly now: () => number = () => Date.now(),
  ) {
    this.sessionsDir = `${root.replace(/\/+$/, '')}/sessions`;
  }

  /** Create the root and sessions dirs with safe modes and ownership. */
  init(): void {
    for (const dir of [this.root, this.sessionsDir]) {
      let st: LinkStat | null = null;
      try {
        st = this.fs.stat(dir);
      } catch {
        st = null;
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`link registry path ${dir} is not a plain directory`);
        }
        const uid = this.fs.uid();
        if (uid !== undefined && st.uid !== undefined && st.uid !== uid) {
          throw new Error(`link registry path ${dir} is owned by another user`);
        }
      } else {
        this.fs.mkdir(dir, 0o700);
      }
    }
  }

  entryPath(sessionId: string): string {
    return `${this.sessionsDir}/${sessionId}${ENTRY_SUFFIX}`;
  }

  socketPath(sessionId: string): string {
    return `${this.sessionsDir}/${sessionId}${SOCKET_SUFFIX}`;
  }

  private assertNotSymlink(targetPath: string): void {
    let st: LinkStat | null = null;
    try {
      st = this.fs.stat(targetPath);
    } catch {
      return; // does not exist yet
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to use symlink at ${targetPath}`);
    }
  }

  writeEntry(entry: LinkSessionEntry): void {
    this.init();
    const targetPath = this.entryPath(entry.sessionId);
    this.assertNotSymlink(targetPath);
    const uid = this.fs.uid();
    try {
      const st = this.fs.stat(targetPath);
      if (uid !== undefined && st.uid !== undefined && st.uid !== uid) {
        throw new Error(`refusing to write entry owned by another user: ${targetPath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // does not exist yet: fine
    }
    this.fs.writeAtomic(
      targetPath,
      JSON.stringify({ ...entry, updatedAt: this.now() }, null, 0) + '\n',
      0o600,
    );
  }

  readEntry(sessionId: string): LinkSessionEntry | null {
    try {
      const raw = this.fs.read(this.entryPath(sessionId));
      const parsed = JSON.parse(raw) as LinkSessionEntry;
      if (!parsed || parsed.version !== 1 || typeof parsed.sessionId !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Update the live fields of an existing entry (name, state, …) without
   * touching its token. No-op when the entry does not exist yet.
   */
  updateLive(entry: LinkSessionEntry): void {
    const existing = this.readEntry(entry.sessionId);
    if (!existing) return;
    this.writeEntry({
      ...existing,
      name: entry.name,
      displayName: entry.displayName,
      state: entry.state,
      model: entry.model,
      permissionMode: entry.permissionMode,
      permissionClass: entry.permissionClass,
      gitBranch: entry.gitBranch,
    });
  }

  removeEntry(sessionId: string): void {
    this.fs.remove(this.entryPath(sessionId));
    this.fs.remove(this.socketPath(sessionId));
  }

  /** Remove only the socket file (e.g. a leftover from a crashed run). */
  removeSocket(sessionId: string): void {
    this.fs.remove(this.socketPath(sessionId));
  }

  /** All entries currently on disk, stale or not. */
  list(): LinkSessionEntry[] {
    let names: string[];
    try {
      names = this.fs.listDir(this.sessionsDir);
    } catch {
      return [];
    }
    const entries: LinkSessionEntry[] = [];
    for (const name of names) {
      if (!name.endsWith(ENTRY_SUFFIX)) continue;
      const sessionId = name.slice(0, -ENTRY_SUFFIX.length);
      const entry = this.readEntry(sessionId);
      if (entry) entries.push(entry);
    }
    return entries.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  /**
   * Liveness check used for authentication: the sender is provably alive if
   * its pid is alive. The socket file is deliberately not part of this check
   * — the very act of connecting over the socket proves the process runs.
   */
  isLive(entry: LinkSessionEntry): boolean {
    return this.fs.pidAlive(entry.pid);
  }

  /**
   * An entry is stale when its pid is dead, or (for listening sessions) its
   * socket file is gone. `cli` senders are one-shot processes that never
   * listen, so for them pid liveness is the only check.
   */
  isStale(entry: LinkSessionEntry): boolean {
    if (!this.fs.pidAlive(entry.pid)) return true;
    if (entry.kind === 'cli') return false;
    try {
      const st = this.fs.stat(entry.socketPath);
      return !st.isSocket();
    } catch {
      return true;
    }
  }

  /** Remove stale entries; return the survivors. */
  pruneStale(): { alive: LinkSessionEntry[]; removed: string[] } {
    const alive: LinkSessionEntry[] = [];
    const removed: string[] = [];
    for (const entry of this.list()) {
      if (this.isStale(entry)) {
        this.removeEntry(entry.sessionId);
        removed.push(entry.sessionId);
      } else {
        alive.push(entry);
      }
    }
    return { alive, removed };
  }

  /**
   * Resolve a user query (name, display name, session id or id prefix) to a
   * live entry. Ambiguous queries return null.
   */
  resolve(query: string): LinkSessionEntry | null {
    const q = query.trim();
    if (q === '') return null;
    const alive = this.list().filter((e) => !this.isStale(e));
    if (alive.length === 0) return null;

    const byId = alive.find((e) => e.sessionId === q);
    if (byId) return byId;

    const byDisplay = alive.filter((e) => e.displayName === q);
    if (byDisplay.length === 1) return byDisplay[0];

    const byName = alive.filter((e) => e.name === q);
    if (byName.length === 1) return byName[0];

    if (q.length >= 4) {
      const byIdPrefix = alive.filter((e) => e.sessionId.startsWith(q));
      if (byIdPrefix.length === 1) return byIdPrefix[0];
    }
    if (q.length >= 3) {
      const byDisplayPrefix = alive.filter((e) => e.displayName.startsWith(q));
      if (byDisplayPrefix.length === 1) return byDisplayPrefix[0];
    }
    return null;
  }
}
