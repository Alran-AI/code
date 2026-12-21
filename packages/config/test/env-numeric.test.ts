import { describe, expect, it } from "vitest";
import {
  parseEnvDurationMs,
  parseEnvInteger,
  parseEnvNumber,
} from "../src/env-numeric.js";

describe("parseEnvNumber (counts/sizes with k/m/g)", () => {
  it.each([
    ["64k", 64_000],
    ["64K", 64_000],
    ["1.5k", 1_500],
    ["2m", 2_000_000],
    ["2M", 2_000_000],
    ["1g", 1_000_000_000],
    ["1G", 1_000_000_000],
    ["60", 60],
    ["0", 0],
    ["3.14", 3.14],
    [".5k", 500],
    ["5.", 5],
    ["+42", 42],
    ["+5k", 5_000],
    [" 42 ", 42],
    [" 64k ", 64_000],
    ["1e3", 1_000],
    ["1E3", 1_000],
    ["1e3k", 1_000_000],
    ["2.5e2", 250],
    ["-0", 0],
  ])("parses %j as %s", (input, expected) => {
    expect(parseEnvNumber(input)).toBe(expected);
  });

  it.each([
    undefined,
    "",
    "   ",
    "abc",
    "k",
    "12x",
    "12kk",
    "60s",
    "60ms",
    "1h",
    "64kb",
    "0x10",
    "0b101",
    "1_000",
    "1,000",
    "Infinity",
    "-Infinity",
    "NaN",
    "4 2",
    "42 k",
    "--5",
    "1e",
    "1e400",
  ])("returns undefined for %j", (input) => {
    expect(parseEnvNumber(input)).toBeUndefined();
  });

  it("returns finite (if imprecise) values for very large inputs", () => {
    // Beyond 2^53 the double loses integer precision but stays finite;
    // only non-finite overflow (Infinity) maps to undefined.
    expect(parseEnvNumber("9e15g")).toBe(9e24);
    const huge = parseEnvNumber("9999999999999999999999g");
    expect(huge).toBeDefined();
    expect(Number.isFinite(huge)).toBe(true);
  });

  it("rejects negatives by default and accepts them with allowNegative", () => {
    expect(parseEnvNumber("-5")).toBeUndefined();
    expect(parseEnvNumber("-5k")).toBeUndefined();
    expect(parseEnvNumber("-5", { allowNegative: true })).toBe(-5);
    expect(parseEnvNumber("-5k", { allowNegative: true })).toBe(-5_000);
    expect(parseEnvNumber("-1.5e2", { allowNegative: true })).toBe(-150);
  });

  it("never returns NaN or Infinity for hostile input", () => {
    for (const input of ["1e400", "9e308k", "-1e400", undefined, ""]) {
      const actual = parseEnvNumber(input, { allowNegative: true });
      if (actual !== undefined) {
        expect(Number.isFinite(actual)).toBe(true);
      }
    }
    expect(parseEnvNumber("1e400")).toBeUndefined();
    expect(parseEnvNumber("9e308k")).toBeUndefined();
  });

  it("tolerates non-string runtime values without throwing", () => {
    // JS callers can hand a config-file number/null despite the static type.
    expect(parseEnvNumber(42 as unknown as string)).toBeUndefined();
    expect(parseEnvNumber(null as unknown as string)).toBeUndefined();
  });
});

describe("parseEnvInteger (truncates after scaling)", () => {
  it.each([
    ["64k", 64_000],
    ["1.5k", 1_500],
    ["1.9", 1],
    ["1.9k", 1_900],
    ["2.9999m", 2_999_900],
    ["1e3", 1_000],
    ["60", 60],
  ])("parses %j as integer %s", (input, expected) => {
    expect(parseEnvInteger(input)).toBe(expected);
  });

  it("truncates toward zero for negatives when allowed", () => {
    expect(parseEnvInteger("-1.9", { allowNegative: true })).toBe(-1);
    expect(parseEnvInteger("-1.9")).toBeUndefined();
    expect(parseEnvInteger("-0.5", { allowNegative: true })).toBe(0);
  });

  it("rejects durations and junk like parseEnvNumber", () => {
    expect(parseEnvInteger("60s")).toBeUndefined();
    expect(parseEnvInteger("abc")).toBeUndefined();
    expect(parseEnvInteger("")).toBeUndefined();
    expect(parseEnvInteger(undefined)).toBeUndefined();
  });

  it("honours integer:true passed directly to parseEnvNumber", () => {
    expect(parseEnvNumber("1.9k", { integer: true })).toBe(1_900);
    expect(parseEnvNumber("1.9")).toBe(1.9);
  });
});

describe("parseEnvDurationMs (plain = ms; ms/s/m/h suffixes)", () => {
  it.each([
    ["60", 60],
    ["60s", 60_000],
    ["60S", 60_000],
    ["500ms", 500],
    ["500MS", 500],
    ["2m", 120_000],
    ["1h", 3_600_000],
    ["1.5s", 1_500],
    ["0.5h", 1_800_000],
    [" 30s ", 30_000],
    ["1e3", 1_000],
    ["1e3ms", 1_000],
  ])("parses %j as %s ms", (input, expected) => {
    expect(parseEnvDurationMs(input)).toBe(expected);
  });

  it.each([
    undefined,
    "",
    "   ",
    "abc",
    "12x",
    "64k",
    "1g",
    "1d",
    "60sec",
    "0x10",
    "1e400",
    "1e308h",
  ])("returns undefined for %j", (input) => {
    expect(parseEnvDurationMs(input)).toBeUndefined();
  });

  it("rejects negatives by default and accepts them with allowNegative", () => {
    expect(parseEnvDurationMs("-5")).toBeUndefined();
    expect(parseEnvDurationMs("-5s")).toBeUndefined();
    expect(parseEnvDurationMs("-5", { allowNegative: true })).toBe(-5);
    expect(parseEnvDurationMs("-5s", { allowNegative: true })).toBe(-5_000);
  });

  it("truncates with integer:true", () => {
    expect(parseEnvDurationMs("1.9s", { integer: true })).toBe(1_900);
    expect(parseEnvDurationMs("1.9")).toBe(1.9);
  });
});

describe("count vs duration disambiguation", () => {
  it("60s is ignored for counts but 60000ms for durations", () => {
    expect(parseEnvNumber("60s")).toBeUndefined();
    expect(parseEnvDurationMs("60s")).toBe(60_000);
  });

  it("2m is mega for counts but minutes for durations", () => {
    expect(parseEnvNumber("2m")).toBe(2_000_000);
    expect(parseEnvDurationMs("2m")).toBe(120_000);
  });

  it("64k is a count unit, not a duration", () => {
    expect(parseEnvNumber("64k")).toBe(64_000);
    expect(parseEnvDurationMs("64k")).toBeUndefined();
  });
});
