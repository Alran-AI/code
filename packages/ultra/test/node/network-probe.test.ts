/** The probe must see what the workers will see: the sandbox's own network, not the host's. */

import { createServer, type Server } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isolation, networkBlockReason, probeWorkerNetwork } from '../../src/node/index.js';

/** Runs `work` against a port that is listening, then closes the server. */
async function listening<T>(work: (port: number) => Promise<T>): Promise<T> {
  const server: Server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    return await work(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A port nothing listens on: taken and given back again. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('the network probe', () => {
  it('sees the network of a sandbox that has it', async () => {
    await listening(async (port) => {
      const result = await probeWorkerNetwork({ host: '127.0.0.1', port, timeoutMs: 5000, isolation: 'none' });
      expect(result).toMatchObject({ ok: true, dns: true, tcp: true });
    });
  });

  it('names a name that does not resolve as the missing piece', async () => {
    const result = await probeWorkerNetwork({ host: 'no-such-host.invalid', timeoutMs: 3000, isolation: 'none' });
    expect(result).toMatchObject({ ok: false, dns: false, tcp: false });
    expect(result.error).toBeTruthy();
  }, 30_000);

  it('names a refused connection as the missing piece', async () => {
    const port = await closedPort();
    const result = await probeWorkerNetwork({ host: '127.0.0.1', port, timeoutMs: 5000, isolation: 'none' });
    expect(result).toMatchObject({ ok: false, dns: true, tcp: false });
    expect(result.error).toContain('connecting to 127.0.0.1');
  }, 30_000);

  it('says what is missing and what to do about it', () => {
    const sealed = {
      ok: false,
      dns: false,
      tcp: false,
      isolation: 'bwrap',
      host: 'github.com',
      port: 443,
      error: 'the name github.com did not resolve (ENOTFOUND)',
    } as const;
    const reason = networkBlockReason(sealed);
    expect(reason).toContain('--network was asked for');
    expect(reason).toContain('the worker sandbox cannot reach the network');
    expect(reason).toContain('the name github.com did not resolve');
    expect(reason).toContain('without --network');
    expect(networkBlockReason({ ...sealed, isolation: 'none' })).toContain('this machine cannot reach the network');
  });

  it.runIf(isolation() === 'bwrap')('sees the network through the sandbox the workers use', async () => {
    await listening(async (port) => {
      const result = await probeWorkerNetwork({ host: '127.0.0.1', port, timeoutMs: 5000 });
      expect(result).toMatchObject({ ok: true, dns: true, tcp: true, isolation: 'bwrap' });
    });
  }, 30_000);
});