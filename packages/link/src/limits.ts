/**
 * Size and rate limits for Link.
 *
 * Defaults: 16 KB per message, 10 messages/minute per sender, identical
 * repeats within 60 s dropped, 50 queued per receiver, 100 held max, held
 * messages dropped after 5 minutes (at most 10), and a sender's one-shot
 * idle notice pending for at most 12 hours.
 */

import { LINK_LIMITS_CAPS, LINK_LIMITS_DEFAULTS, type LinkLimits } from './types.js';

/**
 * Resolves `link.idleNoticeAfterMinutes` (user config, minutes) to the
 * pending-notice TTL a LinkServer enforces. An absent or invalid value falls
 * back to the 12-hour default; the result never exceeds the 24-hour cap.
 */
export function resolveNotifyTtlMs(idleNoticeAfterMinutes: number | undefined): number {
  if (
    typeof idleNoticeAfterMinutes !== 'number' ||
    !Number.isFinite(idleNoticeAfterMinutes) ||
    idleNoticeAfterMinutes <= 0
  ) {
    return LINK_LIMITS_DEFAULTS.notifyTtlMs;
  }
  return Math.min(idleNoticeAfterMinutes * 60_000, LINK_LIMITS_CAPS.notifyTtlMs);
}

export interface MessageValidation {
  ok: boolean;
  reason?: string;
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function validateMessageText(
  text: unknown,
  limits: Pick<LinkLimits, 'maxMessageBytes'>,
): MessageValidation {
  if (typeof text !== 'string') {
    return { ok: false, reason: 'text must be a string' };
  }
  if (text.trim() === '') {
    return { ok: false, reason: 'text must not be empty' };
  }
  const size = byteLength(text);
  if (size > limits.maxMessageBytes) {
    return {
      ok: false,
      reason: `message is ${size} bytes, limit is ${limits.maxMessageBytes}`,
    };
  }
  return { ok: true };
}

export type RateVerdict = { allowed: true } | { allowed: false; reason: 'rate' | 'repeat' };

interface SenderWindow {
  timestamps: number[];
  lastText: string | null;
  lastTextAt: number;
}

/**
 * Per-sender sliding-window rate limit plus identical-repeat dropping.
 * Pure: the clock is injected, so tests drive time deterministically.
 */
export class SendRateLimiter {
  private readonly windows = new Map<string, SenderWindow>();

  constructor(
    private readonly limits: Pick<LinkLimits, 'ratePerMinute' | 'repeatWindowMs'>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  check(senderId: string, text: string): RateVerdict {
    const now = this.now();
    let window = this.windows.get(senderId);
    if (!window) {
      window = { timestamps: [], lastText: null, lastTextAt: 0 };
      this.windows.set(senderId, window);
    }

    if (
      window.lastText === text &&
      now - window.lastTextAt < this.limits.repeatWindowMs
    ) {
      return { allowed: false, reason: 'repeat' };
    }

    const cutoff = now - 60_000;
    window.timestamps = window.timestamps.filter((t) => t > cutoff);
    if (window.timestamps.length >= this.limits.ratePerMinute) {
      return { allowed: false, reason: 'rate' };
    }

    window.timestamps.push(now);
    window.lastText = text;
    window.lastTextAt = now;
    return { allowed: true };
  }
}
