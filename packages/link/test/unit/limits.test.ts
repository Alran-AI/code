import { describe, expect, it } from 'vitest';

import { SendRateLimiter, validateMessageText, byteLength } from '../../src/limits.js';

const limits = { maxMessageBytes: 1024, ratePerMinute: 10, repeatWindowMs: 60_000 };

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
