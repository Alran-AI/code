import { describe, expect, it } from 'vitest';

import {
  SendRateLimiter,
  resolveNotifyTtlMs,
  validateMessageText,
  byteLength,
} from '../../src/limits.js';
import { LINK_LIMITS_CAPS, LINK_LIMITS_DEFAULTS } from '../../src/types.js';

const limits = { maxMessageBytes: 1024, ratePerMinute: 10, repeatWindowMs: 60_000 };

describe('resolveNotifyTtlMs', () => {
  const defaultTtl = LINK_LIMITS_DEFAULTS.notifyTtlMs;
  const cap = LINK_LIMITS_CAPS.notifyTtlMs;

  it('falls back to the 12-hour default when no minutes are configured', () => {
    expect(defaultTtl).toBe(12 * 60 * 60_000);
    expect(resolveNotifyTtlMs(undefined)).toBe(defaultTtl);
  });

  it('converts configured minutes to milliseconds', () => {
    expect(resolveNotifyTtlMs(60)).toBe(60 * 60_000);
    expect(resolveNotifyTtlMs(720)).toBe(defaultTtl);
    expect(resolveNotifyTtlMs(1)).toBe(60_000);
  });

  it('caps the TTL at the 24-hour limit', () => {
    expect(cap).toBe(24 * 60 * 60_000);
    expect(resolveNotifyTtlMs(1440)).toBe(cap);
    expect(resolveNotifyTtlMs(5000)).toBe(cap);
    expect(resolveNotifyTtlMs(Number.MAX_SAFE_INTEGER)).toBe(cap);
  });

  it('falls back to the default for invalid values', () => {
    expect(resolveNotifyTtlMs(0)).toBe(defaultTtl);
    expect(resolveNotifyTtlMs(-5)).toBe(defaultTtl);
    expect(resolveNotifyTtlMs(Number.NaN)).toBe(defaultTtl);
    expect(resolveNotifyTtlMs(Number.POSITIVE_INFINITY)).toBe(defaultTtl);
    expect(resolveNotifyTtlMs('60' as unknown as number)).toBe(defaultTtl);
  });
});

describe('validateMessageText', () => {
  it('accepts a short text', () => {
    expect(validateMessageText('hello', limits)).toEqual({ ok: true });
  });
  it('rejects non-strings', () => {
    expect(validateMessageText(undefined, limits).ok).toBe(false);
    expect(validateMessageText(42, limits).ok).toBe(false);
  });
  it('rejects empty/whitespace text', () => {
    expect(validateMessageText('', limits).ok).toBe(false);
    expect(validateMessageText('   ', limits).ok).toBe(false);
  });
  it('enforces the byte (not character) limit', () => {
    const text = 'é'.repeat(700); // 2 bytes per char = 1400 bytes
    expect(byteLength(text)).toBe(1400);
    const result = validateMessageText(text, limits);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('bytes');
  });
});

describe('SendRateLimiter', () => {
  it('allows up to ratePerMinute per sender', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    for (let i = 0; i < 10; i += 1) {
      expect(limiter.check('s1', `msg ${i}`).allowed).toBe(true);
    }
    expect(limiter.check('s1', 'msg 10')).toEqual({ allowed: false, reason: 'rate' });
  });

  it('rate limits are per sender', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    for (let i = 0; i < 10; i += 1) limiter.check('s1', `msg ${i}`);
    expect(limiter.check('s2', 'other').allowed).toBe(true);
  });

  it('the window slides: old messages drop out after a minute', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    for (let i = 0; i < 10; i += 1) limiter.check('s1', `msg ${i}`);
    now += 60_001;
    expect(limiter.check('s1', 'fresh').allowed).toBe(true);
  });

  it('drops identical repeats within the repeat window', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    expect(limiter.check('s1', 'same').allowed).toBe(true);
    expect(limiter.check('s1', 'same')).toEqual({ allowed: false, reason: 'repeat' });
  });

  it('allows the same text again after the repeat window', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    expect(limiter.check('s1', 'same').allowed).toBe(true);
    now += 60_001;
    expect(limiter.check('s1', 'same').allowed).toBe(true);
  });

  it('different texts are not treated as repeats', () => {
    let now = 1_000_000;
    const limiter = new SendRateLimiter(limits, () => now);
    expect(limiter.check('s1', 'a').allowed).toBe(true);
    expect(limiter.check('s1', 'b').allowed).toBe(true);
    expect(limiter.check('s1', 'a').allowed).toBe(true);
  });
});
