import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LinkRegistry } from '@alran/link';
import { Role, SessionType } from '@alran/system-reminder';

import { LocalDataCollector, type LocalReminderSessionInfo } from '../../src/memory/local-data-collector.js';
import type { LocalMemoryFacade } from '../../src/memory/local-memory-facade.js';

type TestEntry = {
  socket: net.Server;
  socketPath: string;
};

async function createSocket(dir: string, name: string): Promise<TestEntry> {
  const socketPath = path.join(dir, `${name}.sock`);
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.listen(socketPath, () => resolve());
    server.once('error', reject);
  });
  return { socket: server, socketPath };
}

function makeCollector(dataDir: string): LocalDataCollector {
  return new LocalDataCollector({} as LocalMemoryFacade, {
    dataDir: () => dataDir,
    memoryEnabled: () => false,
    userMemoryEnabled: () => false,
    formatDate: () => 'Thu Jan 01 2026 00:00 GMT (UTC)',
  });
}

function makeSession(
  sessionId: string,
  sessionType: SessionType = SessionType.Root,
): LocalReminderSessionInfo {
  return {
    sessionId,
    agentName: 'alran',
    agentRole: 'orchestrator',
    sessionType,
    frameworkType: 'pi-agent',
    workspaceDir: '/w',
    createdAt: 1000,
    updatedAt: 1000,
  } as unknown as LocalReminderSessionInfo;
}

describe('LocalDataCollector — link peers', () => {
  let tmp: string;
  const sockets: TestEntry[] = [];

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'link-collector-'));
  });

  afterEach(async () => {
    for (const { socket } of sockets) {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
    sockets.length = 0;
    rmSync(tmp, { recursive: true, force: true });
  });

  async function writeEntry(
    overrides: Record<string, unknown>,
  ): Promise<string> {
    const socketName = String(overrides.sessionId ?? `s${sockets.length}`);
    const { socket, socketPath } = await createSocket(tmp, socketName);
    sockets.push({ socket, socketPath });
    const registry = new LinkRegistry(path.join(tmp, 'v2', 'link'));
    registry.writeEntry({
      version: 1,
      sessionId: socketName,
      kind: 'session',
      name: socketName,
      displayName: socketName,
      cwd: '/w',
      gitBranch: null,
      model: null,
      permissionMode: 'smart',
      permissionClass: 'asks',
      state: 'idle',
      pid: process.pid,
      socketPath,
      token: 'token',
      updatedAt: Date.now(),
      ...overrides,
    });
    return socketName;
  }

  const msg = { content: 'hi', fromRole: Role.User, turnId: 'turn-1' };

  it('collects live peers for a root session that has a registry entry', async () => {
    const selfId = await writeEntry({ sessionId: 'selfaaaa' });
    await writeEntry({
      sessionId: 'peerbbbb',
      displayName: 'backend',
      cwd: '/proj',
      gitBranch: 'feat/api',
    });

    const collector = makeCollector(tmp);
    const input = await collector.collect(makeSession(selfId), msg, 1);

    expect(input.linkPeers).toHaveLength(1);
    expect(input.linkPeers?.[0]).toMatchObject({
      name: 'backend',
      state: 'idle',
      cwd: '/proj',
      gitBranch: 'feat/api',
    });
    expect(input.linkPeers?.[0].shortId).toBe('bbbb');
  });

  it('leaves linkPeers undefined when the session has no registry entry', async () => {
    await writeEntry({ sessionId: 'peerbbbb' });

    const collector = makeCollector(tmp);
    const input = await collector.collect(makeSession('otherccc'), msg, 1);

    expect(input.linkPeers).toBeUndefined();
  });

  it('does not expose link peers to subagent branch sessions', async () => {
    const selfId = await writeEntry({ sessionId: 'selfaaaa' });
    await writeEntry({ sessionId: 'peerbbbb', displayName: 'backend' });

    const collector = makeCollector(tmp);
    const input = await collector.collect(
      makeSession(selfId, SessionType.Branch),
      msg,
      1,
    );

    expect(input.linkPeers).toBeUndefined();
  });

  it('drops stale peers (dead pid) from the snapshot', async () => {
    const selfId = await writeEntry({ sessionId: 'selfaaaa' });
    const deadSocket = await createSocket(tmp, 'deadpeer');
    sockets.push(deadSocket);
    const registry = new LinkRegistry(path.join(tmp, 'v2', 'link'));
    registry.writeEntry({
      version: 1,
      sessionId: 'deadpeer',
      kind: 'session',
      name: 'dead',
      displayName: 'dead',
      cwd: '/w',
      gitBranch: null,
      model: null,
      permissionMode: 'smart',
      permissionClass: 'asks',
      state: 'idle',
      pid: 999_999_999, // certainly dead
      socketPath: deadSocket.socketPath,
      token: 'token',
      updatedAt: Date.now(),
    });

    const collector = makeCollector(tmp);
    const input = await collector.collect(makeSession(selfId), msg, 1);

    expect(input.linkPeers).toBeUndefined();
  });
});
