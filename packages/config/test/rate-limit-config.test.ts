import { describe, expect, it } from "vitest";
import {
  RETRY_CONFIG_DEFAULTS,
  retryPolicyFromConfig,
} from "../src/retry-config.js";
import {
  RATE_LIMIT_CONFIG_DEFAULTS,
  RATE_LIMIT_MODES,
  combinedRetryPolicy,
  parseRateLimitConfig,
  parseRateLimitIntervalMs,
  rateLimitPolicyFromConfig,
} from "../src/rate-limit-config.js";

describe("rate-limit interval input", () => {
  it.each([
    ["500ms", 500],
    ["500", 500],
    ["1s", 1_000],
    ["2m", 120_000],
    ["0.5s", 500],
  ])("parses %s as %i milliseconds", (input, expected) => {
    expect(parseRateLimitIntervalMs(input)).toBe(expected);
  });

  it.each(["50ms", "1h1m", "tomorrow", "0", "1.5ms"])("rejects invalid interval %s", (input) => {
    expect(parseRateLimitIntervalMs(input)).toBeUndefined();
  });
});

describe("rate-limit config (`rateLimit:` in config.yaml)", () => {
  it("defaults to following the general retry block", () => {
    const { config, warnings } = parseRateLimitConfig(undefined);
    expect(warnings).toEqual([]);
    expect(config).toEqual(RATE_LIMIT_CONFIG_DEFAULTS);
    // `default` produces no override, so the general policy governs a 429 too.
    expect(rateLimitPolicyFromConfig(config, RETRY_CONFIG_DEFAULTS)).toBeUndefined();
    expect(combinedRetryPolicy(RETRY_CONFIG_DEFAULTS, config)).toEqual(retryPolicyFromConfig(RETRY_CONFIG_DEFAULTS));
  });

  it("accepts every behavior and the custom waits", () => {
    const { config, warnings } = parseRateLimitConfig({
      mode: "infinite",
      maxRetries: 25,
      initialDelayMs: 3_000,
      maxDelayMs: 45_000,
      maxElapsedMs: 900_000,
      retryIntervalMs: 500,
    });
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      mode: "infinite",
      maxRetries: 25,
      initialDelayMs: 3_000,
      maxDelayMs: 45_000,
      maxElapsedMs: 900_000,
      retryIntervalMs: 500,
    });
  });

  it("maps each mode to a retry-loop override", () => {
    const retry = RETRY_CONFIG_DEFAULTS;
    expect(rateLimitPolicyFromConfig({ ...RATE_LIMIT_CONFIG_DEFAULTS, mode: "none" }, retry)).toEqual({
      maxRetries: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
      maxRetryElapsedMs: 0,
    });
    expect(rateLimitPolicyFromConfig({ ...RATE_LIMIT_CONFIG_DEFAULTS, mode: "once" }, retry)).toEqual({
      maxRetries: 1,
      baseDelayMs: retry.initialDelayMs,
      maxDelayMs: retry.maxDelayMs,
      maxRetryElapsedMs: retry.maxElapsedMs,
    });
  });

  it("keeps `infinite` bounded by the waits unless a person caps them", () => {
    const unbounded = rateLimitPolicyFromConfig(
      { ...RATE_LIMIT_CONFIG_DEFAULTS, mode: "infinite" },
      RETRY_CONFIG_DEFAULTS,
    );
    expect(unbounded?.maxRetries).toBe(Number.POSITIVE_INFINITY);
    expect(unbounded?.maxRetryElapsedMs).toBe(Number.POSITIVE_INFINITY);
    expect(unbounded?.baseDelayMs).toBe(RATE_LIMIT_CONFIG_DEFAULTS.initialDelayMs);
    expect(unbounded?.maxDelayMs).toBe(RATE_LIMIT_CONFIG_DEFAULTS.maxDelayMs);
    expect(unbounded?.retryIntervalMs).toBeUndefined();

    const fixedInterval = rateLimitPolicyFromConfig(
      { ...RATE_LIMIT_CONFIG_DEFAULTS, mode: "infinite", retryIntervalMs: 500 },
      RETRY_CONFIG_DEFAULTS,
    );
    expect(fixedInterval?.retryIntervalMs).toBe(500);
    expect(fixedInterval?.maxRetries).toBe(Number.POSITIVE_INFINITY);
    expect(fixedInterval?.maxRetryElapsedMs).toBe(Number.POSITIVE_INFINITY);

    const capped = rateLimitPolicyFromConfig(
      { ...RATE_LIMIT_CONFIG_DEFAULTS, mode: "infinite", maxRetries: 10, maxElapsedMs: 120_000 },
      RETRY_CONFIG_DEFAULTS,
    );
    expect(capped?.maxRetries).toBe(10);
    expect(capped?.maxRetryElapsedMs).toBe(120_000);
  });

  it("corrects a wrong value and says so, instead of refusing to start", () => {
    const { config, warnings } = parseRateLimitConfig({
      mode: "forever",
      maxRetries: "many",
      initialDelayMs: 5,
      maxDelayMs: 500,
      maxElapsedMs: 999_999_999,
      colour: "blue",
    });
    expect(config.mode).toBe(RATE_LIMIT_CONFIG_DEFAULTS.mode);
    expect(config.maxRetries).toBe(RATE_LIMIT_CONFIG_DEFAULTS.maxRetries);
    expect(config.initialDelayMs).toBe(100);
    expect(config.maxDelayMs).toBe(500);
    expect(config.maxElapsedMs).toBe(86_400_000);
    expect(warnings.join("\n")).toMatch(/rateLimit\.mode "forever" is not a behavior/);
    expect(warnings.join("\n")).toMatch(/rateLimit\.maxRetries must be a whole number/);
    expect(warnings.join("\n")).toMatch(/rateLimit\.initialDelayMs must be between 100 and 600000; using 100/);
    expect(warnings.join("\n")).toMatch(/rateLimit\.maxElapsedMs must be between/);
    expect(warnings.join("\n")).toMatch(/rateLimit\.colour is not a setting/);
  });

  it("never lets the longest wait be shorter than the first", () => {
    const { config, warnings } = parseRateLimitConfig({ initialDelayMs: 4_000, maxDelayMs: 1_000 });
    expect(config.maxDelayMs).toBe(4_000);
    expect(warnings.join("\n")).toMatch(/rateLimit\.maxDelayMs \(1000\) is below rateLimit\.initialDelayMs \(4000\)/);
  });

  it("falls back to the defaults for a block that is not a mapping", () => {
    const bad = parseRateLimitConfig(["x"]);
    expect(bad.config).toEqual(RATE_LIMIT_CONFIG_DEFAULTS);
    expect(bad.warnings.join("\n")).toMatch(/rateLimit must be a mapping/);
  });

  it("carries the override into the combined policy only when the mode is not default", () => {
    const none = parseRateLimitConfig({ mode: "none" }).config;
    const combined = combinedRetryPolicy(RETRY_CONFIG_DEFAULTS, none);
    expect(combined.rateLimit).toEqual({ maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryElapsedMs: 0 });
    expect(combined.maxRetries).toBe(RETRY_CONFIG_DEFAULTS.maxRetries);

    const combinedDefault = combinedRetryPolicy(RETRY_CONFIG_DEFAULTS, RATE_LIMIT_CONFIG_DEFAULTS);
    expect(combinedDefault.rateLimit).toBeUndefined();
  });
});

describe("rate-limit modes", () => {
  it("exposes the four behaviors", () => {
    expect(RATE_LIMIT_MODES).toEqual(["default", "none", "once", "infinite"]);
  });
});
