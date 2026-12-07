import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import { BpeTokenEstimator } from "../src/token-estimator.js";

describe("BpeTokenEstimator bounded tokenizer input", () => {
  it("splits very long symbol runs into bounded exact-tokenizer calls", () => {
    const calls: number[] = [];
    const estimator = new BpeTokenEstimator((text) => {
      calls.push(text.length);
      if (text.length > 256)
        throw new Error("unbounded symbol run reached tokenizer");
      return new Array(Math.max(1, text.length)).fill(0);
    });

    const text = "⭐".repeat(32_768);
    expect(estimator.estimateTextTokens(text)).toBe(32_768);
    expect(calls.length).toBeGreaterThan(100);
    expect(Math.max(...calls)).toBeLessThanOrEqual(256);
  });

  it("splits long Unicode whitespace runs without changing ordinary text counts", () => {
    const calls: number[] = [];
    const estimator = new BpeTokenEstimator((text) => {
      calls.push(text.length);
      if (text.length > 256)
        throw new Error("unbounded whitespace run reached tokenizer");
      return new Array(text.length).fill(0);
    });

    expect(estimator.estimateTextTokens("\u3000".repeat(4_096))).toBe(4_096);
    expect(Math.max(...calls)).toBeLessThanOrEqual(256);
    calls.length = 0;
    expect(estimator.estimateTextTokens("ordinary text ".repeat(20))).toBe(
      "ordinary text ".repeat(20).length,
    );
    expect(calls).toHaveLength(1);
  });

  it("keeps the conservative byte bound for oversized alphanumeric runs", () => {
    const estimator = new BpeTokenEstimator((text) =>
      new Array(text.length).fill(0),
    );
    expect(estimator.estimateTextTokens("Ж".repeat(5_000))).toBe(
      Buffer.byteLength("Ж".repeat(5_000), "utf8"),
    );
  });

  it("reuses successful content counts", () => {
    let calls = 0;
    const estimator = new BpeTokenEstimator((text) => {
      calls += 1;
      return new Array(text.length).fill(0);
    });
    const text = "cached text";
    expect(estimator.estimateTextTokens(text)).toBe(text.length);
    expect(estimator.estimateTextTokens(text)).toBe(text.length);
    expect(calls).toBe(1);
  });
});
