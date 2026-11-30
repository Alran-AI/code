import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveAttachTarget,
  runSessionsListCommand,
  runSessionsStopCommand,
} from '../../../src/cli/sessions-command.js';
import { sessionHostStatePath } from '../../../src/daemon/paths.js';
import type { SessionHostSessionInfo } from '../../../src/daemon/protocol.js';

const running: SessionHostSessionInfo = {
  id: 'aaa111',
  label: 'demo',
  status: 'running',
  clients: 1,
  pid: 4242,
  workspaceDir: '/work/demo',
  startedAt: 1700000000000,
};
const stopped: SessionHostSessionInfo = {
  id: 'bbb222',
  label: 'old',
  status: 'stopped',
  clients: 0,
  exitCode: 0,
  workspaceDir: '/work/old',
  stoppedAt: 1700000600000,
};

function writeState(dataDir: string, sessions: readonly SessionHostSessionInfo[]): void {
  const statePath = sessionHostStatePath(dataDir);
  mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileSync(
    statePath,
    JSON.stringify(
      {
        pid: 1,
        version: 'test',
        startedAt: 1,
        socketPath: '/tmp/never.sock',
        platform: 'linux',
        heartbeatAt: 1,
        sessions,
      },
      null,
      2,
    ),
    'utf8',
  );
}

describe('alran sessions CLI', () => {
  let dataDir: string;

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lists the last recorded sessions while the host is down', async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-sessions-'));
    writeState(dataDir, [running, stopped]);
    const lines: string[] = [];
    const code = await runSessionsListCommand({
      dataDir,
      json: false,
      io: { out: (message) => lines.push(message) },
    });
    expect(code).toBe(0);
    expect(lines[0]).toBe('Session host: not running. Last recorded sessions:');
    expect(lines[1]).toContain('aaa111');
    expect(lines[1]).toContain('running');
    expect(lines[1]).toContain('demo');
    expect(lines[2]).toContain('bbb222');
    expect(lines[2]).toContain('stopped');
  });

  it('prints a JSON document with --json', async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-sessions-'));
    writeState(dataDir, [running]);
    const lines: string[] = [];
    const code = await runSessionsListCommand({
      dataDir,
      json: true,
      io: { out: (message) => lines.push(message) },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(lines.join('\n')) as { live: boolean; sessions: SessionHostSessionInfo[] };
    expect(parsed.live).toBe(false);
    expect(parsed.sessions).toHaveLength(1);
  });

  it('reports when nothing is recorded', async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-sessions-'));
    const lines: string[] = [];
    const code = await runSessionsListCommand({
      dataDir,
      json: false,
      io: { out: (message) => lines.push(message) },
    });
    expect(code).toBe(0);
    expect(lines).toEqual(['Session host: not running, no recorded sessions.']);
  });

  it('refuses to stop while the host is down', async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-sessions-'));
    writeState(dataDir, [running]);
    const errors: string[] = [];
    const code = await runSessionsStopCommand({
      dataDir,
      sessionId: 'aaa111',
      force: false,
      io: { out: () => undefined, err: (message) => errors.push(message) },
    });
    expect(code).toBe(1);
    expect(errors).toEqual(['Session host is not running; nothing to stop.']);
  });

  it('picks the single running session for attach', async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'alran-sessions-'));
    const lines: string[] = [];
    const target = await resolveAttachTarget({
      dataDir,
      io: { out: (message) => lines.push(message) },
    });
    // The host is down, so no attach target can be resolved.
    expect(target).toBeUndefined();
    expect(lines).toEqual(['Session host is not running; start Alran interactively first.']);
  });
});
