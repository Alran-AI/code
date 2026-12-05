// What Alran Code does when a model request is rate limited (an HTTP 429, or a tokens-per-minute
// limit). The general `retry:` block already retries rate-limited requests alongside every other
// transient failure; this block overrides *only* the rate-limited category so a person can decide
// how hard Alran should push through a rate limit:
//
//   rateLimit:
//     mode: none        # fail the call at once, no retry on a 429
//     # mode: once      # retry exactly one more time, then fail
//     # mode: infinite  # keep retrying; the waits below shape how patient it is
//     # mode: default   # (the default) let the general `retry:` block decide
//     maxRetries: 20        # 'infinite' only: at most this many retries per request; 0 = unbounded
//     initialDelayMs: 2000  # 'infinite' only: the first wait; each later wait doubles
//     maxDelayMs: 60000     # 'infinite' only: the longest single wait (a Retry-After is capped by it)
//     maxElapsedMs: 600000  # 'infinite' only: stop once the waits would outlast this; 0 = no limit
//
// A rate limit is not a permanent failure, so (unlike `retry.retryOn`) narrowing what is retried is
// not a concern here: an invalid key or a used-up plan is never retried whatever this block says.

import {
  type RateLimitRetryPolicy,
  type RetryConfig,
  type RetryPolicyForRuntime,
  RETRY_CONFIG_DEFAULTS,
  retryPolicyFromConfig,
} from './retry-config.js';

/** The rate-limit behaviors a person can choose. */
export const RATE_LIMIT_MODES = ['default', 'none', 'once', 'infinite'] as const;
export type RateLimitMode = (typeof RATE_LIMIT_MODES)[number];

export interface RateLimitConfig {
  /** `default` follows the general `retry:` block; the other modes override rate-limited retries. */
  mode: RateLimitMode;
  /** 'infinite' only. At most this many retries per request; 0 keeps retrying with no count cap. */
  maxRetries: number;
  /** 'infinite' only. The first wait, in milliseconds; each later wait doubles up to `maxDelayMs`. */
  initialDelayMs: number;
  /** 'infinite' only. The longest single wait. A provider's `Retry-After` is capped by it too. */
  maxDelayMs: number;
  /** 'infinite' only. Stop when the waits would outlast this many milliseconds; 0 = no limit. */
  maxElapsedMs: number;
}

export interface PartialRateLimitConfig {
  mode?: string;
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxElapsedMs?: number;
}

export const RATE_LIMIT_CONFIG_DEFAULTS: Readonly<RateLimitConfig> = Object.freeze({
  mode: 'default',
  maxRetries: 0,
  initialDelayMs: 2_000,
  maxDelayMs: 60_000,
  maxElapsedMs: 0,
});

export const RATE_LIMIT_CONFIG_LIMITS = Object.freeze({
  maxRetries: { min: 0, max: 1_000 },
  initialDelayMs: { min: 100, max: 600_000 },
  maxDelayMs: { min: 100, max: 3_600_000 },
  maxElapsedMs: { min: 0, max: 86_400_000 },
});

export interface RateLimitConfigParseResult {
  readonly config: RateLimitConfig;
  /** What was wrong in the file and what was used instead. A wrong value never stops startup. */
  readonly warnings: readonly string[];
}

const KNOWN_KEYS = new Set(['mode', 'maxRetries', 'initialDelayMs', 'maxDelayMs', 'maxElapsedMs']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMode(raw: unknown, warnings: string[]): RateLimitMode {
  if (raw === undefined || raw === null) return RATE_LIMIT_CONFIG_DEFAULTS.mode;
  const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((RATE_LIMIT_MODES as readonly string[]).includes(name)) return name as RateLimitMode;
  warnings.push(
    `rateLimit.mode "${String(raw)}" is not a behavior (${RATE_LIMIT_MODES.join(', ')}); using ${RATE_LIMIT_CONFIG_DEFAULTS.mode}.`,
  );
  return RATE_LIMIT_CONFIG_DEFAULTS.mode;
}

function integerInRange(
  value: unknown,
  key: keyof typeof RATE_LIMIT_CONFIG_LIMITS,
  fallback: number,
  warnings: string[],
): number {
  if (value === undefined || value === null) return fallback;
  const { min, max } = RATE_LIMIT_CONFIG_LIMITS[key];
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isInteger(number)) {
    warnings.push(`rateLimit.${key} must be a whole number; using ${fallback}.`);
    return fallback;
  }
  if (number < min || number > max) {
    const clamped = Math.min(max, Math.max(min, number));
    warnings.push(`rateLimit.${key} must be between ${min} and ${max}; using ${clamped}.`);
    return clamped;
  }
  return number;
}

/**
 * Read the `rateLimit:` block of the config file. Everything is optional; a missing or invalid value
 * falls back to the default and is reported in `warnings` instead of failing the start.
 */
export function parseRateLimitConfig(raw: unknown): RateLimitConfigParseResult {
  const warnings: string[] = [];
  if (raw === undefined || raw === null) {
    return { config: structuredClone(RATE_LIMIT_CONFIG_DEFAULTS) as RateLimitConfig, warnings };
  }
  if (!isRecord(raw)) {
    return {
      config: structuredClone(RATE_LIMIT_CONFIG_DEFAULTS) as RateLimitConfig,
      warnings: [
        'rateLimit must be a mapping (mode, maxRetries, initialDelayMs, maxDelayMs, maxElapsedMs); using the defaults.',
      ],
    };
  }
  for (const key of Object.keys(raw)) if (!KNOWN_KEYS.has(key)) warnings.push(`rateLimit.${key} is not a setting; ignored.`);

  const mode = parseMode(raw.mode, warnings);
  const maxRetries = integerInRange(raw.maxRetries, 'maxRetries', RATE_LIMIT_CONFIG_DEFAULTS.maxRetries, warnings);
  const initialDelayMs = integerInRange(raw.initialDelayMs, 'initialDelayMs', RATE_LIMIT_CONFIG_DEFAULTS.initialDelayMs, warnings);
  let maxDelayMs = integerInRange(raw.maxDelayMs, 'maxDelayMs', RATE_LIMIT_CONFIG_DEFAULTS.maxDelayMs, warnings);
  if (maxDelayMs < initialDelayMs) {
    warnings.push(`rateLimit.maxDelayMs (${maxDelayMs}) is below rateLimit.initialDelayMs (${initialDelayMs}); using ${initialDelayMs}.`);
    maxDelayMs = initialDelayMs;
  }
  const maxElapsedMs = integerInRange(raw.maxElapsedMs, 'maxElapsedMs', RATE_LIMIT_CONFIG_DEFAULTS.maxElapsedMs, warnings);

  return { config: { mode, maxRetries, initialDelayMs, maxDelayMs, maxElapsedMs }, warnings };
}

/**
 * The retry-loop override for a rate-limit configuration, or `undefined` when the mode is `default`
 * (the general `retry:` block then governs rate-limited retries too). The wait parameters of the
 * general block are the fallback for `once`, so a bare `mode: once` reuses them.
 */
export function rateLimitPolicyFromConfig(
  config: Partial<RateLimitConfig> | undefined,
  retry: RetryConfig | undefined,
): RateLimitRetryPolicy | undefined {
  const effective: RateLimitConfig = { ...RATE_LIMIT_CONFIG_DEFAULTS, ...config };
  const general = retry ?? RETRY_CONFIG_DEFAULTS;
  switch (effective.mode) {
    case 'none':
      return { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryElapsedMs: 0 };
    case 'once':
      return {
        maxRetries: 1,
        baseDelayMs: general.initialDelayMs,
        maxDelayMs: general.maxDelayMs,
        maxRetryElapsedMs: general.maxElapsedMs,
      };
    case 'infinite':
      return {
        maxRetries: effective.maxRetries > 0 ? effective.maxRetries : Number.POSITIVE_INFINITY,
        baseDelayMs: effective.initialDelayMs,
        maxDelayMs: effective.maxDelayMs,
        maxRetryElapsedMs: effective.maxElapsedMs > 0 ? effective.maxElapsedMs : Number.POSITIVE_INFINITY,
      };
    case 'default':
    default:
      return undefined;
  }
}

/**
 * Merge the general retry policy with the rate-limit override, returning the shape the retry loop of
 * `@alran/agent-core` takes (`LLMRetryPolicy`). The override only applies when `rateLimit.mode` is
 * not `default`; otherwise the general policy alone governs rate-limited retries too.
 */
export function combinedRetryPolicy(
  retry: RetryConfig | undefined,
  rateLimit: Partial<RateLimitConfig> | undefined,
): RetryPolicyForRuntime {
  const policy = retryPolicyFromConfig(retry);
  const override = rateLimitPolicyFromConfig(rateLimit, retry);
  return override ? { ...policy, rateLimit: override } : policy;
}
