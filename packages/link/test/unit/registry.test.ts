import { describe, expect, it } from 'vitest';

import { LinkRegistry, type LinkRegistryFs, type LinkStat } from '../../src/registry.js';
import type { LinkSessionEntry } from '../../src/types.js';

/** In-memory filesystem for registry unit tests. */
function fakeFs(opts: {
  uid?: number;
  deadPids?: Set<number>;
  symlinkAt?: string;
  otherOwnedAt?: string;
}) {
  const files = new Map<string, { data: string; uid?: number; kind: 'file' | 'socket' }>();
  const dirs = new Set<string>();

  const statOf = (p: string): LinkStat | null => {
    if (p === (opts.symlinkAt ?? '__never__')) {
      return {
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => true,
        isSocket: () => false,
      };
    }
    if (dirs.has(p)) {
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        isSocket: () => false,
        uid: opts.uid,
      };
    }
    const f = files.get(p);
    if (!f) return null;
    return {
      isFile: () => f.kind === 'file',
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isSocket: () => f.kind === 'socket',
      uid: p === (opts.otherOwnedAt ?? '__never__') ? 99999 : opts.uid,
    };
  };

  const fs: LinkRegistryFs = {
    mkdir(p: string): void {
      dirs.add(p);
    },
    stat(p: string): LinkStat {
      const st = statOf(p);
      if (!st) {
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return st;
    },
    read(p: string): string {
      const f = files.get(p);
      if (!f) {
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return f.data;
    },
    writeAtomic(p: string, data: string): void {
      files.set(p, { data, uid: opts.uid, kind: 'file' });
    },
    append(p: string, data: string): void {
      const f = files.get(p);
      files.set(p, { data: (f?.data ?? '') + data, uid: opts.uid, kind: 'file' });
    },
    remove(p: string): void {
      files.delete(p);
    },
    listDir(p: string): string[] {
      const prefix = p.endsWith('/') ? p : `${p}/`;
      return [...files.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
        .filter((k) => k.includes('/') === false);
    },
    pidAlive(pid: number): boolean {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      return !opts.deadPids?.has(pid);
    },
    uid: () => opts.uid,
  };
  return { fs, files };
}

function entry(over: Partial<LinkSessionEntry> = {}): LinkSessionEntry {
  const sessionId = over.sessionId ?? 'mvs_aaaabbbbccccdddd';
  return {
    version: 1,
    sessionId,
    kind: 'session',
    name: 'alpha',
    displayName: 'alpha',
    cwd: '/tmp/x',
    gitBranch: 'main',
    model: 'test-model',
    permissionMode: 'default',
    permissionClass: 'asks',
    state: 'idle',
    pid: 1234,
    socketPath: `/tmp/link/sessions/${sessionId}.sock`,
    token: `tok-${sessionId.slice(-4)}`,
    updatedAt: 1,
    ...over,
  };
}

describe('LinkRegistry', () => {
  const root = '/tmp/fake-link';

  it('writes and reads entries', () => {
    const { fs } = fakeFs({ uid: 1000 });
    const reg = new LinkRegistry(root, fs, () => 42);
    reg.writeEntry(entry({}));
    const read = reg.readEntry('mvs_aaaabbbbccccdddd');
    expect(read?.name).toBe('alpha');
    expect(read?.updatedAt).toBe(42);
  });

  it('refuses to write through a symlink at the entry path', () => {
    const { fs } = fakeFs({ uid: 1000, symlinkAt: `${root}/sessions/mvs_aaaabbbbccccdddd.json` });
    const reg = new LinkRegistry(root, fs);
    expect(() => reg.writeEntry(entry({}))).toThrow(/symlink/);
  });

  it('refuses a registry root owned by another user', () => {
    const files = new Map<string, { data: string }>();
    const fs: LinkRegistryFs = {
      ...fakeFs({ uid: 1000 }).fs,
      stat: (p: string) => {
        if (p === root || p === `${root}/sessions`) {
          return {
            isFile: () => false,
            isDirectory: () => true,
            isSymbolicLink: () => false,
            isSocket: () => false,
            uid: 99999,
          };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    void files;
    const reg = new LinkRegistry(root, fs);
    expect(() => reg.init()).toThrow(/another user/);
  });

  it('prunes entries with a dead pid', () => {
    const { fs, files } = fakeFs({ uid: 1000, deadPids: new Set([1234]) });
    const reg = new LinkRegistry(root, fs);
    reg.writeEntry(entry({}));
    files.set(entry({}).socketPath, { data: '', kind: 'socket', uid: 1000 });
    const { alive, removed } = reg.pruneStale();
    expect(alive).toHaveLength(0);
    expect(removed).toEqual(['mvs_aaaabbbbccccdddd']);
  });

  it('keeps entries whose pid lives and socket exists', () => {
    const { fs, files } = fakeFs({ uid: 1000 });
    const reg = new LinkRegistry(root, fs);
    const e = entry({});
    reg.writeEntry(e);
    files.set(e.socketPath, { data: '', kind: 'socket', uid: 1000 });
    expect(reg.isStale(e)).toBe(false);
    const { alive } = reg.pruneStale();
    expect(alive).toHaveLength(1);
  });

  it('treats a live pid without socket as stale (crash without cleanup)', () => {
    const { fs } = fakeFs({ uid: 1000 });
    const reg = new LinkRegistry(root, fs);
    expect(reg.isStale(entry({}))).toBe(true);
  });

  it('cli entries are alive while their pid lives, without a socket', () => {
    const { fs } = fakeFs({ uid: 1000 });
    const reg = new LinkRegistry(root, fs);
    expect(reg.isStale(entry({ kind: 'cli', socketPath: '/tmp/none.sock' }))).toBe(false);
  });

  it('resolves by name, display name, id, id prefix and rejects ambiguity', () => {
    const { fs, files } = fakeFs({ uid: 1000 });
    const reg = new LinkRegistry(root, fs);
    const a = entry({ sessionId: 'mvs_1111111111111111111111111111aaaa', name: 'alpha' });
    const b = entry({
      sessionId: 'mvs_2222222222222222222222222222bbbb',
      name: 'shared',
      displayName: 'shared-2222',
    });
    const c = entry({
      sessionId: 'mvs_3333333333333333333333333333cccc',
      name: 'shared',
      displayName: 'shared-3333',
    });
    for (const e of [a, b, c]) {
      reg.writeEntry(e);
      files.set(e.socketPath, { data: '', kind: 'socket', uid: 1000 });
    }
    expect(reg.resolve('alpha')?.sessionId).toBe(a.sessionId);
    expect(reg.resolve('shared-2222')?.sessionId).toBe(b.sessionId);
    expect(reg.resolve(a.sessionId)?.sessionId).toBe(a.sessionId);
    expect(reg.resolve('mvs_33333')?.sessionId).toBe(c.sessionId);
    expect(reg.resolve('shared')).toBeNull(); // ambiguous name
    expect(reg.resolve('nope')).toBeNull();
  });
});
