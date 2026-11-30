import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionHostStatePath } from '../../../src/daemon/paths.js';
import {
  readSessionHostState,
  SessionHostRegistry,
} from '../../../src/daemon/registry.js';

const daemonInfo = {
  pid: 999,
  version: 'test',
  startedAt: 1000,
  socketPath: '/tmp/fixture.sock',
  platform: 'linux',
};

describe('SessionHostRegistry', () => {
  let dataDir: string;

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const newRegistry = (nowMs = Date.now) => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-bg-registry-'));
    return new SessionHostRegistry({ dataDir, nowMs });
  };

  it('creates running sessions with stable fields', () => {
    const registry = newRegistry(() => 42);
    const record = registry.createSession({ args: ['--session', 'x'], cwd: '/work/demo' });
    expect(record).toMatchObject({
      status: 'running',
      clients: 0,
      startedAt: 42,
      cwd: '/work/demo',
      workspaceDir: '/work/demo',
      args: ['--session', 'x'],
    });
    expect(record.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it('lists running before stopped, and keeps stopped most-recent first', () => {
    let now = 1;
    const registry = newRegistry(() => now);
    const first = registry.createSession({ args: [], cwd: '/a' });
    const second = registry.createSession({ args: [], cwd: '/b' });
    now = 2;
    registry.stopSession(first.id, 0);
    now = 3;
    registry.stopSession(second.id, 1);

    const listed = registry.listSessions();
    expect(listed.map((session) => session.id)).toEqual([second.id, first.id]);
    expect(listed[0]).toMatchObject({ status: 'stopped', exitCode: 1, stoppedAt: 3 });
    expect(listed[1]).toMatchObject({ status: 'stopped', exitCode: 0, stoppedAt: 2 });
  });

  it('keeps only the last fifty stopped sessions', () => {
    const registry = newRegistry();
    for (let index = 0; index < 55; index += 1) {
      const record = registry.createSession({ args: [], cwd: `/w${index}` });
      registry.stopSession(record.id, 0);
    }
    expect(registry.listSessions()).toHaveLength(50);
    expect(registry.runningSessions()).toHaveLength(0);
  });

  it('updates label (truncated to 120 chars), pid, and client count', () => {
    const registry = newRegistry();
    const record = registry.createSession({ args: [], cwd: '/x' });
    registry.setLabel(record.id, 'a'.repeat(150));
    registry.setPid(record.id, 1234);
    registry.setClients(record.id, 2);
    const [listed] = registry.listSessions();
    expect(listed).toMatchObject({ pid: 1234, clients: 2 });
    expect(listed?.label).toHaveLength(120);
  });

  it('persists state that readSessionHostState can validate', () => {
    const registry = newRegistry(() => 777);
    registry.createSession({ args: [], cwd: '/x' });
    registry.touchHeartbeat();
    registry.persistBestEffort(daemonInfo);
    const state = readSessionHostState(dataDir);
    expect(state).toMatchObject({ pid: 999, version: 'test', startedAt: 1000, heartbeatAt: 777 });
    expect(state?.sessions).toHaveLength(1);
  });

  it('returns undefined for corrupt state files', () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-bg-registry-'));
    const statePath = sessionHostStatePath(dataDir);
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, 'not json', 'utf8');
    expect(readSessionHostState(dataDir)).toBeUndefined();
  });
});
