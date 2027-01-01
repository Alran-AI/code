import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import {
  LINK_LIMITS_DEFAULTS,
  LinkClient,
  LinkLogger,
  LinkRegistry,
  LinkServer,
  LoopGuard,
  createCliSenderEntry,
  encodeFrame,
  nodeLinkRegistryFs,
  sendToSession,
  type HeldMessage,
  type LinkDeliverArgs,
  type LinkLimits,
  type LinkSessionEntry,
  type SendResult,
} from '../../src/index.js';

const nodeFs = nodeLinkRegistryFs();

function makeEntry(
  sessionId: string,
  root: string,
  over: Partial<LinkSessionEntry> = {},
): LinkSessionEntry {
  return {
    version: 1,
    sessionId,
    kind: 'session',
    name: `name-${sessionId.slice(-4)}`,
    displayName: `name-${sessionId.slice(-4)}`,
    cwd: '/tmp/link-test',
    gitBranch: 'main',
    model: 'test-model',
    permissionMode: 'default',
    permissionClass: 'asks',
    state: 'busy',
    pid: process.pid,
    socketPath: path.join(root, 'sessions', `${sessionId}.sock`),
    token: `tok-${randomBytes(8).toString('hex')}`,
    updatedAt: Date.now(),
    ...over,
  };
}

interface TestServer {
  server: LinkServer;
  registry: LinkRegistry;
  logger: LinkLogger;
  entry: () => LinkSessionEntry;
  entryValue: LinkSessionEntry;
  delivered: LinkDeliverArgs[];
  heldSeen: HeldMessage[];
  loopGuard: LoopGuard;
  setPermissionClass: (c: 'asks' | 'bypass') => void;
  setInbound: (p: 'accept' | 'hold' | 'refuse' | undefined) => void;
}

let tmpDir: string;
let root: string;
let registry: LinkRegistry;
let logger: LinkLogger;
const servers: TestServer[] = [];

beforeEach(() => {
  // Unix socket paths are capped at 104 characters (sun_path) on macOS.
  // CI runners nest TMPDIR (/var/folders/.../T) so deep that session socket
  // paths built on it overflow, so prefer the short always-writable /tmp
  // root there.
  const tmpRoot =
    process.platform === 'darwin' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'link-test-'));
  root = path.join(tmpDir, 'v2', 'link');
  registry = new LinkRegistry(root, nodeFs);
  logger = new LinkLogger(path.join(root, 'messages.jsonl'), nodeFs);
});

afterEach(async () => {
  for (const t of servers.splice(0)) await t.server.stop('exited').catch(() => undefined);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function startServer(
  sessionId: string,
  over: Partial<LinkSessionEntry> & { inbound?: 'accept' | 'hold' | 'refuse'; limits?: LinkLimits } = {},
): TestServer {
  const { inbound, limits, ...entryOver } = over;
  const entryValue = makeEntry(sessionId, root, entryOver);
  let permissionClass: 'asks' | 'bypass' = entryValue.permissionClass;
  let currentInbound: 'accept' | 'hold' | 'refuse' | undefined = inbound;
  const entry = () => ({ ...entryValue, permissionClass });
  registry.writeEntry({ ...entryValue, permissionClass });
  const loopGuard = new LoopGuard(10);
  const delivered: LinkDeliverArgs[] = [];
  const heldSeen: HeldMessage[] = [];
  const server = new LinkServer({
    entry,
    registry,
    logger,
    limits: limits ?? LINK_LIMITS_DEFAULTS,
    inbound: () => currentInbound,
    permissionClass: () => permissionClass,
    loopGuard,
    ports: {
      deliver: async (args) => {
        delivered.push(args);
      },
      onHeld: (h) => heldSeen.push(h),
      onLoopStopped: () => undefined,
      onEntryUpdate: () => undefined,
    },
  });
  const testServer: TestServer = {
    server,
    registry,
    logger,
    entry,
    entryValue,
    delivered,
    heldSeen,
    loopGuard,
    setPermissionClass: (c) => {
      permissionClass = c;
      entryValue.permissionClass = c;
      registry.writeEntry({ ...entryValue, permissionClass: c });
    },
    setInbound: (p) => {
      currentInbound = p;
    },
  };
  servers.push(testServer);
  await server.start();
  return testServer;
}

function makeCliSender(name?: string): LinkSessionEntry {
  const sender = createCliSenderEntry({ registry, name, cwd: process.cwd() });
  registry.writeEntry(sender);
  return sender;
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const startAt = Date.now();
  while (!cond()) {
    if (Date.now() - startAt > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('LinkServer (real unix sockets)', () => {
  it('delivers between two asking sessions and wraps the text in the trust envelope', async () => {
    const a = await startServer('mvs_aaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const sender = makeCliSender('willi-send');
    const result = await sendToSession({
      registry,
      targetQuery: a.entryValue.displayName,
      sender,
      text: 'hello from the test',
    });
    expect(result).toEqual({ outcome: 'delivered' });
    expect(a.delivered).toHaveLength(1);
    expect(a.delivered[0].envelope).toContain('NOT from the user');
    expect(a.delivered[0].envelope).toContain('hello from the test');
    expect(a.delivered[0].fromName).toBe('willi-send');
    // the log has an honest row
    const rows = logger.readAll();
    expect(rows.some((r) => r.outcome === 'delivered' && r.fromName === 'willi-send')).toBe(true);
    await a.server.stop('exited');
  });

  it('holds when the receiver asks and the sender bypasses; approval delivers, denial drops', async () => {
    const a = await startServer('mvs_bbbbbbbbbbbbbbbbbbbbbbbb'); // asks
    const bEntry = makeEntry('mvs_cccccccccccccccccccccccc', root, { permissionClass: 'bypass' });
    registry.writeEntry(bEntry);
    const client = new LinkClient({
      socketPath: a.server.socketPath,
      from: bEntry.sessionId,
      kind: 'session',
      token: bEntry.token,
      fromName: bEntry.displayName,
    });

    const heldResult = await client.send('first: bypass asking', false);
    expect(heldResult.outcome).toBe('held');
    expect(a.heldSeen).toHaveLength(1);
    expect(a.server.listHeld()).toHaveLength(1);

    // approve the first one
    const heldId = a.server.listHeld()[0].id;
    expect(a.server.decideHeld(heldId, true)).toBe(true);
    await waitFor(() => a.delivered.length === 1);
    expect(a.delivered[0].text).toBe('first: bypass asking');

    // deny the second one (different text to avoid the repeat filter)
    const second = await client.send('second: will be denied', false);
    expect(second.outcome).toBe('held');
    const secondId = a.server.listHeld()[0].id;
    expect(a.server.decideHeld(secondId, false)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(a.delivered).toHaveLength(1);
    const rows = logger.readAll();
    expect(rows.some((r) => r.outcome === 'held-denied')).toBe(true);
    await a.server.stop('exited');
  });

  it('delivers when both sides bypass permissions', async () => {
    const a = await startServer('mvs_dddddddddddddddddddddddd', { permissionClass: 'bypass' });
    const bEntry = makeEntry('mvs_eeeeeeeeeeeeeeeeeeeeeeee', root, { permissionClass: 'bypass' });
    registry.writeEntry(bEntry);
    const client = new LinkClient({
      socketPath: a.server.socketPath,
      from: bEntry.sessionId,
      kind: 'session',
      token: bEntry.token,
      fromName: bEntry.displayName,
    });
    const result = await client.send('both bypass', false);
    expect(result.outcome).toBe('delivered');
    await a.server.stop('exited');
  });

  it('holds when the receiver bypasses and the sender asks', async () => {
    const a = await startServer('mvs_ffffffffffffffffffffffff', { permissionClass: 'bypass' });
    const sender = makeCliSender('asking-cli'); // permissionClass 'asks'
    const result = await sendToSession({
      registry,
      targetQuery: a.entryValue.displayName,
      sender,
      text: 'asks -> bypass',
    });
    expect(result.outcome).toBe('held');
    await a.server.stop('exited');
  });

  describe('explicit link.inbound overrides the table', () => {
    it('refuse always refuses', async () => {
      const a = await startServer('mvs_000100010001000100010001', { inbound: 'refuse' });
      const bEntry = makeEntry('mvs_000200020002000200020002', root, { permissionClass: 'bypass' });
      registry.writeEntry(bEntry);
      const client = new LinkClient({
        socketPath: a.server.socketPath,
        from: bEntry.sessionId,
        kind: 'session',
        token: bEntry.token,
        fromName: bEntry.displayName,
      });
      const result = await client.send('should be refused', false);
      expect(result.outcome).toBe('refused');
      expect(a.delivered).toHaveLength(0);
      await a.server.stop('exited');
    });

    it('accept delivers even from a bypassing sender to an asking receiver', async () => {
      const a = await startServer('mvs_000300030003000300030003', { inbound: 'accept' });
      const bEntry = makeEntry('mvs_000400040004000400040004', root, { permissionClass: 'bypass' });
      registry.writeEntry(bEntry);
      const client = new LinkClient({
        socketPath: a.server.socketPath,
        from: bEntry.sessionId,
        kind: 'session',
        token: bEntry.token,
        fromName: bEntry.displayName,
      });
      const result = await client.send('accepted anyway', false);
      expect(result.outcome).toBe('delivered');
      await a.server.stop('exited');
    });

    it('hold holds even two bypassing sides', async () => {
      const a = await startServer('mvs_000500050005000500050005', {
        inbound: 'hold',
        permissionClass: 'bypass',
      });
      const bEntry = makeEntry('mvs_000600060006000600060006', root, { permissionClass: 'bypass' });
      registry.writeEntry(bEntry);
      const client = new LinkClient({
        socketPath: a.server.socketPath,
        from: bEntry.sessionId,
        kind: 'session',
        token: bEntry.token,
        fromName: bEntry.displayName,
      });
      const result = await client.send('held by config', false);
      expect(result.outcome).toBe('held');
      await a.server.stop('exited');
    });
  });

  it('refuses oversized messages', async () => {
    const a = await startServer('mvs_101010101010101010101010');
    const sender = makeCliSender('big');
    const big = 'x'.repeat(LINK_LIMITS_DEFAULTS.maxMessageBytes + 1);
    const result = await sendToSession({ registry, targetQuery: a.entryValue.displayName, sender, text: big });
    expect(result.outcome).toBe('refused');
    expect(a.delivered).toHaveLength(0);
    await a.server.stop('exited');
  });

  it('enforces the per-sender rate limit (10/min)', async () => {
    const a = await startServer('mvs_202020202020202020202020');
    const sender = makeCliSender('fast');
    const results: SendResult[] = [];
    for (let i = 0; i < 11; i += 1) {
      results.push(
        await sendToSession({
          registry,
          targetQuery: a.entryValue.displayName,
          sender,
          text: `burst message ${i}`,
        }),
      );
    }
    const delivered = results.filter((r) => r.outcome === 'delivered').length;
    const rateLimited = results.filter((r) => r.reason === 'rate-limited').length;
    expect(delivered).toBe(10);
    expect(rateLimited).toBe(1);
    await a.server.stop('exited');
  });

  it('drops identical repeats within 60 seconds', async () => {
    const a = await startServer('mvs_303030303030303030303030');
    const sender = makeCliSender('repeat');
    const first = await sendToSession({
      registry,
      targetQuery: a.entryValue.displayName,
      sender,
      text: 'once is enough',
    });
    const second = await sendToSession({
      registry,
      targetQuery: a.entryValue.displayName,
      sender,
      text: 'once is enough',
    });
    expect(first.outcome).toBe('delivered');
    expect(second).toEqual({ outcome: 'refused', reason: 'repeat' });
    await a.server.stop('exited');
  });

  it('refuses when the queue is full (deliberately slow deliver)', async () => {
    const guard = new LoopGuard(0);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let inflight = 0;
    const queueEntry = makeEntry('mvs_414141414141414141414141', root);
    registry.writeEntry(queueEntry);
    const queueServer = new LinkServer({
      entry: () => queueEntry,
      registry,
      logger,
      limits: { ...LINK_LIMITS_DEFAULTS, queueLimit: 2 },
      inbound: () => 'accept',
      permissionClass: () => 'asks',
      loopGuard: guard,
      ports: {
        deliver: async () => {
          inflight += 1;
          await gate;
          inflight -= 1;
        },
        onHeld: () => undefined,
        onLoopStopped: () => undefined,
      },
    });
    servers.push({
      server: queueServer,
      registry,
      logger,
      entry: () => queueEntry,
      entryValue: queueEntry,
      delivered: [],
      heldSeen: [],
      loopGuard: guard,
      setPermissionClass: () => undefined,
      setInbound: () => undefined,
    });
    await queueServer.start();
    const sender = makeCliSender('queue');
    const p1 = sendToSession({ registry, targetQuery: queueEntry.displayName, sender, text: 'q 0' });
    const p2 = sendToSession({ registry, targetQuery: queueEntry.displayName, sender, text: 'q 1' });
    await waitFor(() => inflight === 2, 5000);
    const third = await sendToSession({
      registry,
      targetQuery: queueEntry.displayName,
      sender,
      text: 'q 2',
    });
    expect(third).toEqual({ outcome: 'refused', reason: 'queue-full' });
    release?.();
    const results = await Promise.all([p1, p2]);
    expect(results.every((r) => r.outcome === 'delivered')).toBe(true);
    await queueServer.stop('exited');
  });

  it('stops answering after 10 message-triggered turns (loop guard)', async () => {
    const sender = makeCliSender('loop');
    const guard = new LoopGuard(10);
    const loopEntry = makeEntry('mvs_515151515151515151515151', root);
    registry.writeEntry(loopEntry);
    const loopServer = new LinkServer({
      entry: () => loopEntry,
      registry,
      logger,
      limits: { ...LINK_LIMITS_DEFAULTS, ratePerMinute: 600 },
      inbound: () => 'accept',
      permissionClass: () => 'asks',
      loopGuard: guard,
      ports: {
        deliver: async () => {
          guard.noteMessageTriggeredTurn();
        },
        onHeld: () => undefined,
        onLoopStopped: () => undefined,
      },
    });
    servers.push({
      server: loopServer,
      registry,
      logger,
      entry: () => loopEntry,
      entryValue: loopEntry,
      delivered: [],
      heldSeen: [],
      loopGuard: guard,
      setPermissionClass: () => undefined,
      setInbound: () => undefined,
    });
    await loopServer.start();
    const outcomes: SendResult[] = [];
    for (let i = 0; i < 11; i += 1) {
      outcomes.push(
        await sendToSession({
          registry,
          targetQuery: loopEntry.displayName,
          sender,
          text: `loop round ${i}`,
        }),
      );
    }
    expect(outcomes.filter((r) => r.outcome === 'delivered').length).toBe(10);
    expect(outcomes[10]).toEqual({ outcome: 'refused', reason: 'loop-guard' });
    expect(guard.isStopped()).toBe(true);
    guard.noteUserInput();
    const afterUser = await sendToSession({
      registry,
      targetQuery: loopEntry.displayName,
      sender,
      text: 'after user input',
    });
    expect(afterUser.outcome).toBe('delivered');
    await loopServer.stop('exited');
  });

  it('refuses a sender with a wrong token (authentication failed)', async () => {
    const a = await startServer('mvs_606060606060606060606060');
    const bEntry = makeEntry('mvs_616161616161616161616161', root);
    registry.writeEntry(bEntry);
    const client = new LinkClient({
      socketPath: a.server.socketPath,
      from: bEntry.sessionId,
      kind: 'session',
      token: 'wrong-token',
      fromName: bEntry.displayName,
    });
    const result = await client.send('nope', false);
    expect(result).toEqual({ outcome: 'unreachable', reason: 'authentication failed' });
    expect(a.delivered).toHaveLength(0);
    await a.server.stop('exited');
  });

  it('refuses an unknown sender (not in the registry)', async () => {
    const a = await startServer('mvs_626262626262626262626262');
    const client = new LinkClient({
      socketPath: a.server.socketPath,
      from: 'mvs_ffffffffffffffffffffffff',
      kind: 'session',
      token: 'whatever',
      fromName: 'ghost',
    });
    const result = await client.send('ghost here', false);
    expect(result).toEqual({ outcome: 'unreachable', reason: 'authentication failed' });
    await a.server.stop('exited');
  });

  it('destroys connections that speak before hello', async () => {
    const a = await startServer('mvs_636363636363636363636363');
    console.error('DBG socketPath:', a.server.socketPath, 'len', a.server.socketPath.length);
    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect(a.server.socketPath);
      socket.once('error', (e) => console.error('DBG conn error', e.code));
      socket.once('data', (d) => console.error('DBG client data', d.toString()));
      socket.once('connect', () => {
        socket.write(
          encodeFrame({
            type: 'send',
            id: 'x',
            msg: { from: 'mvs_777777777777777777777777', fromName: 'x', text: 'too early' },
          }) + '\n',
        );
      });
      socket.once('close', () => resolve(true));
      setTimeout(() => resolve(false), 3000);
    });
    expect(closed).toBe(true);
    expect(a.delivered).toHaveLength(0);
    await a.server.stop('exited');
  });

  it('sends the idle notice exactly once, when the target goes idle', async () => {
    const a = await startServer('mvs_707070707070707070707070');
    const b = await startServer('mvs_717171717171717171717171');
    // b's client identity = b's own entry
    const client = new LinkClient({
      socketPath: b.server.socketPath,
      from: a.entryValue.sessionId,
      kind: 'session',
      token: a.entryValue.token,
      fromName: a.entryValue.displayName,
    });
    const result = await client.send('ping', true);
    expect(result.outcome).toBe('delivered');
    expect(b.server.pendingNoticeCount()).toBe(1);

    // b goes idle -> notice goes to a
    b.server.setState('idle');
    await waitFor(() => a.delivered.some((d) => d.kind === 'notice'), 5000);
    const notices = a.delivered.filter((d) => d.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain('is now idle');

    // going idle again must not send another notice
    b.server.setState('idle');
    await new Promise((r) => setTimeout(r, 200));
    expect(a.delivered.filter((d) => d.kind === 'notice')).toHaveLength(1);
    await a.server.stop('exited');
    await b.server.stop('exited');
  });

  it('expires a pending idle notice once its TTL passes', async () => {
    const a = await startServer('mvs_727272727272727272727272');
    const b = await startServer('mvs_737373737373737373737373', {
      limits: { ...LINK_LIMITS_DEFAULTS, notifyTtlMs: 80 },
    });
    const client = new LinkClient({
      socketPath: b.server.socketPath,
      from: a.entryValue.sessionId,
      kind: 'session',
      token: a.entryValue.token,
      fromName: a.entryValue.displayName,
    });
    const result = await client.send('ping', true);
    expect(result.outcome).toBe('delivered');
    expect(b.server.pendingNoticeCount()).toBe(1);

    // The configured TTL passes before the target goes idle: the notice
    // expired, so nothing is delivered and the log records the expiry.
    await new Promise((r) => setTimeout(r, 200));
    b.server.setState('idle');
    await new Promise((r) => setTimeout(r, 300));
    expect(a.delivered.filter((d) => d.kind === 'notice')).toHaveLength(0);
    expect(logger.readAll().some((r) => r.outcome === 'notice-expired')).toBe(true);
    await a.server.stop('exited');
    await b.server.stop('exited');
  });

  it('removes the entry on stop; sending after stop reports unreachable', async () => {
    const a = await startServer('mvs_808080808080808080808080');
    const sender = makeCliSender('late');
    await a.server.stop('exited');
    expect(registry.readEntry(a.entryValue.sessionId)).toBeNull();
    const result = await sendToSession({
      registry,
      targetQuery: a.entryValue.displayName,
      sender,
      text: 'too late',
    });
    expect(result.outcome).toBe('unreachable');
  });

  it('sends an exited notice when the target stops', async () => {
    const a = await startServer('mvs_818181818181818181818181');
    const b = await startServer('mvs_828282828282828282828282');
    const client = new LinkClient({
      socketPath: b.server.socketPath,
      from: a.entryValue.sessionId,
      kind: 'session',
      token: a.entryValue.token,
      fromName: a.entryValue.displayName,
    });
    await client.send('ping before exit', true);
    await b.server.stop('exited');
    await waitFor(() => a.delivered.some((d) => d.kind === 'notice'), 5000);
    expect(a.delivered.find((d) => d.kind === 'notice')?.text).toContain('has exited');
    await a.server.stop('exited');
  });

  it('redacts secret-looking strings in the log but not in delivery', async () => {
    const a = await startServer('mvs_909090909090909090909090');
    const sender = makeCliSender('secrets');
    const text = 'please use api_key=supersecret123456789 for the endpoint';
    const result = await sendToSession({ registry, targetQuery: a.entryValue.displayName, sender, text });
    expect(result.outcome).toBe('delivered');
    expect(a.delivered[0].text).toBe(text); // delivery keeps the original
    const rows = logger.readAll();
    const row = rows.find((r) => r.outcome === 'delivered');
    expect(row?.text).toContain('[redacted]');
    expect(row?.text).not.toContain('supersecret123456789');
    await a.server.stop('exited');
  });
});
