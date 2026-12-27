/**
 * `link.idleNoticeAfterMinutes` must actually control how long a pending
 * one-shot idle notice stays pending.
 *
 * Two real link hosts (real Unix sockets in a temporary, shared data dir,
 * recording steer ports instead of a runtime) exchange a `notifyWhenIdle`
 * message; an injected clock fast-forwards past the configured notice
 * lifetime on the receiving host. Before this setting was wired, the
 * receiver always used the hardcoded 12 h default.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TuiLinkHost } from '../../src/runtime/link-host.js';

const SENDER = 'mvs_ttl_sender';
const RECEIVER = 'mvs_ttl_receiver';

interface SteerRecord {
  readonly sessionId: string;
  readonly content: string;
}

let tmpDir: string | null = null;
const hosts: TuiLinkHost[] = [];

afterEach(async () => {
  while (hosts.length > 0) {
    const host = hosts.pop();
    await host?.unbindSession().catch(() => undefined);
  }
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the link notice');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface Setup {
  readonly hostA: TuiLinkHost;
  readonly hostB: TuiLinkHost;
  readonly steeredA: SteerRecord[];
  readonly steeredB: SteerRecord[];
  readonly advance: (ms: number) => void;
  readonly readLog: () => ReturnType<TuiLinkHost['tailLog']>;
}

async function setup(idleNoticeAfterMinutes?: number): Promise<Setup> {
  // Unix socket paths are capped at 104 characters (sun_path) on macOS; the
  // link package's own tests prefer the short /tmp root there for the same
  // reason.
  const tmpRoot =
    process.platform === 'darwin' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'link-ttl-'));

  // Both hosts share one data dir so the registry sees both sessions, like
  // two real alran sessions on one machine. Only the receiver gets the fake
  // clock: it is the side that registers and fires pending notices.
  let now = 1_760_000_000_000;
  const steeredA: SteerRecord[] = [];
  const steeredB: SteerRecord[] = [];
  const linkConfig = { enabled: true, ...(idleNoticeAfterMinutes === undefined ? {} : { idleNoticeAfterMinutes }) };
  const shared = {
    dataDir: tmpDir,
    permissionMode: 'default',
    permissionClass: 'asks' as const,
    // Keep join-notice traffic out of the recorded steer ports.
    sendJoinNotices: false,
  };
  const hostA = new TuiLinkHost({
    ...shared,
    linkConfig,
    runtime: {
      steer: async (input) => {
        steeredA.push({ sessionId: input.sessionId, content: input.message.content });
        return { turnId: `a-${steeredA.length}`, mode: 'steered' };
      },
    },
  });
  const hostB = new TuiLinkHost({
    ...shared,
    linkConfig,
    clock: () => now,
    runtime: {
      steer: async (input) => {
        steeredB.push({ sessionId: input.sessionId, content: input.message.content });
        return { turnId: `b-${steeredB.length}`, mode: 'steered' };
      },
    },
  });
  hosts.push(hostA, hostB);
  await hostA.bindSession(SENDER);
  await hostB.bindSession(RECEIVER);
  return {
    hostA,
    hostB,
    steeredA,
    steeredB,
    advance: (ms: number) => {
      now += ms;
    },
    readLog: () => hostB.tailLog(100),
  };
}

const idleNotice = (records: readonly SteerRecord[]): SteerRecord[] =>
  records.filter((record) => record.content.includes('is now idle'));

describe('link.idleNoticeAfterMinutes reaches the receiving session', () => {
  it('delivers the one-shot notice when the receiver goes idle inside the window', async () => {
    const { hostA, hostB, steeredA, steeredB, readLog } = await setup(1);
    // The receiver is busy when the message lands ...
    hostB.noteState(RECEIVER, { busy: true });
    const result = await hostA.send(RECEIVER, 'ping', true);
    expect(result.outcome).toBe('delivered');
    // The message itself reached the receiver's steer port, enveloped.
    expect(steeredB.some((record) => record.content.includes('ping'))).toBe(true);
    // ... and going idle inside the 1-minute window fires the notice.
    hostB.noteState(RECEIVER, { busy: false });
    // Poll the log line rather than the steer record: the append is the last
    // step of the notice chain, so observing it makes teardown deterministic.
    await waitFor(() => readLog().some((record) => record.outcome === 'notice-sent'));
    // Exactly once, and the delivered message carries the notice.
    expect(readLog().filter((record) => record.outcome === 'notice-sent')).toHaveLength(1);
    expect(idleNotice(steeredA)[0]?.content).toContain('is now idle');
  });

  it('drops the notice once the configured lifetime has passed', async () => {
    const { hostA, hostB, steeredA, advance, readLog } = await setup(1);
    hostB.noteState(RECEIVER, { busy: true });
    const result = await hostA.send(RECEIVER, 'ping', true);
    expect(result.outcome).toBe('delivered');
    // Past the configured 1-minute lifetime ...
    advance(61_000);
    // ... going idle no longer delivers it; the expiry is logged instead.
    hostB.noteState(RECEIVER, { busy: false });
    expect(idleNotice(steeredA)).toHaveLength(0);
    expect(readLog().some((record) => record.outcome === 'notice-expired')).toBe(true);
  });

  it('keeps the 12 h package default when the setting is absent', async () => {
    const { hostA, hostB, steeredA, advance, readLog } = await setup();
    hostB.noteState(RECEIVER, { busy: true });
    const result = await hostA.send(RECEIVER, 'ping', true);
    expect(result.outcome).toBe('delivered');
    // Two minutes is far past the 1-minute window the other tests use, but
    // far inside the 12 h default: the notice must still be delivered.
    advance(2 * 60_000);
    hostB.noteState(RECEIVER, { busy: false });
    await waitFor(() => readLog().some((record) => record.outcome === 'notice-sent'));
    expect(idleNotice(steeredA)).toHaveLength(1);
  });
});
