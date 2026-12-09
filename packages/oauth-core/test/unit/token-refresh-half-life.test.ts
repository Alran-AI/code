import { afterEach, describe, expect, it } from 'vitest';

import {
  TOKEN_REFRESH_SKEW_MAX_MS,
  TOKEN_REFRESH_SKEW_MIN_MS,
  tokenRefreshSkewMs,
} from '../../src/auth-core.js';
import { ALRAN_OAUTH_AUDIENCE, ALRAN_OAUTH_CLIENT_ID } from '../../src/contracts.js';
import type { StoredCredential } from '../../src/credential-store/types.js';
import { FileStore } from '../../src/credential-store/file-store.js';
import { createLocalAuthFixture } from '../helpers/local-auth.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const EPOCH = 1_800_000_000_000;

function credential(overrides: Partial<StoredCredential> = {}): StoredCredential {
  return {
    schemaVersion: 1,
    accessToken: 'access-x',
    refreshToken: 'refresh-x',
    tokenType: 'Bearer',
    clientId: ALRAN_OAUTH_CLIENT_ID,
    scopes: ['agent.default'],
    audience: ALRAN_OAUTH_AUDIENCE,
    expiresAtMs: EPOCH + 280_000,
    issuedAtMs: EPOCH,
    generation: 1,
    loginEpoch: 'epoch-x',
    ...overrides,
  };
}

describe('tokenRefreshSkewMs', () => {
  it('uses half the lifetime for a five-minute token', () => {
    expect(tokenRefreshSkewMs(credential())).toBe(140_000);
  });

  it('caps the skew at 300s for a long-lived token', () => {
    expect(
      tokenRefreshSkewMs(credential({ expiresAtMs: EPOCH + 24 * 3_600_000 })),
    ).toBe(TOKEN_REFRESH_SKEW_MAX_MS);
  });

  it('floors the skew at 30s, capped at half-life for very short tokens', () => {
    // 70s lifetime: half-life is 35s, above the floor.
    expect(
      tokenRefreshSkewMs(credential({ expiresAtMs: EPOCH + 70_000 })),
    ).toBe(35_000);
    // 100s lifetime: half-life is 50s.
    expect(
      tokenRefreshSkewMs(credential({ expiresAtMs: EPOCH + 100_000 })),
    ).toBe(50_000);
    // 40s lifetime: half-life (20s) is below the 30s floor, so the skew is
    // capped at half-life and the token stays usable for its first half.
    expect(
      tokenRefreshSkewMs(credential({ expiresAtMs: EPOCH + 40_000 })),
    ).toBe(20_000);
  });

  it('returns no skew when issuedAtMs is absent (legacy credential)', () => {
    const legacy = credential();
    delete legacy.issuedAtMs;
    expect(tokenRefreshSkewMs(legacy)).toBe(0);
  });

  it('returns no skew for a non-positive lifetime', () => {
    expect(tokenRefreshSkewMs(credential({ expiresAtMs: EPOCH }))).toBe(0);
  });
});

describe('getAccessToken half-life refresh (fixed clock)', () => {
  it('reuses a 5-minute token at 2:29 and refreshes it at 2:31', async () => {
    const f = await createLocalAuthFixture({ expiresInSec: 300 });
    cleanups.push(f.cleanup);
    const core = f.createCore();
    await core.login();

    // t=0: freshly issued; reused without a refresh grant.
    const initial = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });
    expect(f.calls.refresh).toBe(0);

    // t=2:29 (149s < 150s half-life): still the same lease, no refresh.
    f.advanceTime(149_000);
    await expect(
      core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
    ).resolves.toEqual(initial);
    expect(f.calls.refresh).toBe(0);

    // t=2:31 (151s > 150s half-life): refresh-due, exactly one refresh.
    f.advanceTime(2_000);
    const refreshed = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });
    expect(f.calls.refresh).toBe(1);
    expect(refreshed.accessToken).not.toBe(initial.accessToken);

    // The refreshed token is itself reused until its own half-life.
    await expect(
      core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
    ).resolves.toEqual(refreshed);
    expect(f.calls.refresh).toBe(1);
  });

  it('refreshes an expired token', async () => {
    const f = await createLocalAuthFixture({ expiresInSec: 300 });
    cleanups.push(f.cleanup);
    const core = f.createCore();
    await core.login();
    const initial = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });

    f.advanceTime(301_000);
    const refreshed = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });
    expect(f.calls.refresh).toBe(1);
    expect(refreshed.accessToken).not.toBe(initial.accessToken);
  });

  it('keeps legacy behaviour for a credential without issuedAtMs: reused until expiry', async () => {
    const f = await createLocalAuthFixture({ expiresInSec: 300 });
    cleanups.push(f.cleanup);
    const core = f.createCore();

    // Commit a legacy-shaped credential (no issuedAtMs) via the external-login
    // path, which stamps the issue time; then strip it from the store to
    // simulate a credential persisted before half-life refresh existed.
    await core.commitExternalLogin(({ generation, loginEpoch }) =>
      credential({
        generation,
        loginEpoch,
        expiresAtMs: EPOCH + 300_000,
        issuedAtMs: undefined,
      }),
    );
    const store = new FileStore({ authHome: f.namespace.namespaceHome });
    const stored = await store.get(f.namespace.credentialKey);
    expect(stored).not.toBeNull();
    const legacy = { ...stored! };
    delete legacy.issuedAtMs;
    await store.put(f.namespace.credentialKey, legacy);

    // Past the (unrecoverable) half-life but inside the caller validity:
    // legacy credentials are NOT proactively refreshed.
    f.advanceTime(200_000);
    await expect(
      core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
    ).resolves.toMatchObject({ expiresAtMs: EPOCH + 300_000 });
    expect(f.calls.refresh).toBe(0);

    // Once expired, the legacy credential refreshes as before. The refresh
    // path re-reads state, whose generation still matches the legacy record.
    f.advanceTime(101_000);
    await core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 });
    expect(f.calls.refresh).toBe(1);
  });

  it('caps proactive refresh at 5min before expiry for a 24h token', async () => {
    const f = await createLocalAuthFixture({ expiresInSec: 86_400 });
    cleanups.push(f.cleanup);
    const core = f.createCore();
    await core.login();
    const initial = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });
    expect(f.calls.refresh).toBe(0);

    // 6 minutes before expiry (> 300s skew): reused, no refresh.
    f.advanceTime(86_400_000 - 360_000);
    await expect(
      core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 }),
    ).resolves.toEqual(initial);
    expect(f.calls.refresh).toBe(0);

    // 4 minutes before expiry (< 300s skew cap): refresh-due.
    f.advanceTime(120_000);
    const refreshed = await core.getAccessToken({
      requiredScopes: ['agent.default'],
      minValidityMs: 30_000,
    });
    expect(f.calls.refresh).toBe(1);
    expect(refreshed.accessToken).not.toBe(initial.accessToken);
  });

  it('honours a caller minValidityMs larger than the skew', async () => {
    const f = await createLocalAuthFixture({ expiresInSec: 3_600 });
    cleanups.push(f.cleanup);
    const core = f.createCore();
    await core.login();
    await core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 30_000 });

    // 50 minutes remain: above the 300s skew but below a 60-minute request.
    f.advanceTime(600_000);
    await core.getAccessToken({ requiredScopes: ['agent.default'], minValidityMs: 3_600_000 });
    expect(f.calls.refresh).toBe(1);
  });
});
