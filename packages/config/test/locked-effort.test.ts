import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getConfigPath,
  resetConfig,
  resolveConfigFromRaw,
  setLegacyByokProviderMigrationEnabled,
  setManagedPresetBaseUrlSyncEnabled,
} from "../src/config.js";
import {
  getLockedEffortLevel,
  parseLockedEffortLevel,
  resolveEffectiveEffort,
} from "../src/locked-effort.js";
import { updateLocalModelSelection } from "../src/local-model-provider-write.js";

const OPTIONS = ["low", "medium", "high", "xhigh"];

describe("resolveEffectiveEffort", () => {
  it("lock wins over requested and model default when supported", () => {
    expect(
      resolveEffectiveEffort({
        lockedEffortLevel: "high",
        requestedEffort: "low",
        modelEffortOptions: OPTIONS,
        modelDefaultEffort: "medium",
      }),
    ).toMatchObject({
      effectiveEffort: "high",
      appliedEffort: "high",
      source: "locked",
      lockedEffortLevel: "high",
      lockApplied: true,
    });
  });

  it("lock unset preserves requested effort", () => {
    expect(
      resolveEffectiveEffort({
        requestedEffort: "low",
        modelEffortOptions: OPTIONS,
        modelDefaultEffort: "medium",
      }),
    ).toMatchObject({ effectiveEffort: "low", source: "requested", lockApplied: false });
  });

  it("unsupported lock falls back to model default, not requested, with metadata", () => {
    const result = resolveEffectiveEffort({
      lockedEffortLevel: "max",
      requestedEffort: "low",
      modelEffortOptions: OPTIONS,
      modelDefaultEffort: "medium",
    });
    expect(result).toMatchObject({
      effectiveEffort: "medium",
      source: "modelDefault",
      lockedEffortLevel: "max",
      lockApplied: false,
    });
    expect(result.reason).toContain("lockedEffortLevel");
    expect(result.reason).toContain("not supported");
  });

  it("unsupported lock with no model default degrades to supported requested effort", () => {
    expect(
      resolveEffectiveEffort({
        lockedEffortLevel: "max",
        requestedEffort: "low",
        modelEffortOptions: OPTIONS,
      }),
    ).toMatchObject({
      effectiveEffort: "low",
      source: "requested",
      lockedEffortLevel: "max",
      lockApplied: false,
    });
  });

  it("lock applies when the model declares no effortOptions vocabulary", () => {
    expect(
      resolveEffectiveEffort({ lockedEffortLevel: "high", requestedEffort: "low" }),
    ).toMatchObject({ effectiveEffort: "high", source: "locked", lockApplied: true });
  });

  it("trims whitespace; empty requested/lock are treated as unset", () => {
    expect(
      resolveEffectiveEffort({
        lockedEffortLevel: "  ",
        requestedEffort: " high ",
        modelEffortOptions: OPTIONS,
        modelDefaultEffort: "medium",
      }),
    ).toMatchObject({ effectiveEffort: "high", source: "requested", lockApplied: false });
  });

  it("unsupported requested effort falls through to model default (historical rule)", () => {
    expect(
      resolveEffectiveEffort({
        requestedEffort: "removed",
        modelEffortOptions: OPTIONS,
        modelDefaultEffort: "medium",
      }),
    ).toMatchObject({ effectiveEffort: "medium", source: "modelDefault" });
  });

  it("resolves nothing when no tier supplies a level", () => {
    const result = resolveEffectiveEffort({});
    expect(result.effectiveEffort).toBeUndefined();
    expect(result.lockApplied).toBe(false);
  });
});

describe("parseLockedEffortLevel", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["non-string number", 42],
    ["non-string boolean", true],
    ["non-string object", { level: "high" }],
  ])("ignores invalid %s with a diagnostic", (_label, value) => {
    const result = parseLockedEffortLevel(value);
    expect(result.lockedEffortLevel).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("lockedEffortLevel");
  });

  it.each([
    ["absent", undefined],
    ["null", null],
  ])("treats %s as unset without a warning", (_label, value) => {
    expect(parseLockedEffortLevel(value)).toEqual({ warnings: [] });
  });

  it("trims a valid level", () => {
    expect(parseLockedEffortLevel("  high ")).toEqual({
      lockedEffortLevel: "high",
      warnings: [],
    });
  });

  it("getLockedEffortLevel normalizes from a config-shaped object", () => {
    expect(getLockedEffortLevel({ lockedEffortLevel: " high " })).toBe("high");
    expect(getLockedEffortLevel({ lockedEffortLevel: " " })).toBeUndefined();
    expect(getLockedEffortLevel({})).toBeUndefined();
  });
});

describe("lockedEffortLevel in resolveConfigFromRaw", () => {
  const dataDir = "/tmp/alran-locked-effort-test";

  it("populates the lock and empty warnings from a valid value", () => {
    const config = resolveConfigFromRaw({ lockedEffortLevel: " high " }, dataDir);
    expect(config.lockedEffortLevel).toBe("high");
    expect(config.lockedEffortLevelWarnings).toEqual([]);
  });

  it("ignores an empty lock safely with a warning, behavior otherwise unchanged", () => {
    const config = resolveConfigFromRaw(
      { lockedEffortLevel: "  ", defaultModelThinking: { effort: "low" } },
      dataDir,
    );
    expect(config.lockedEffortLevel).toBeUndefined();
    expect(config.lockedEffortLevelWarnings).toHaveLength(1);
    expect(config.defaultModelThinking).toEqual({ effort: "low" });
  });

  it("ignores a non-string lock safely with a warning", () => {
    const config = resolveConfigFromRaw({ lockedEffortLevel: 42 }, dataDir);
    expect(config.lockedEffortLevel).toBeUndefined();
    expect(config.lockedEffortLevelWarnings).toHaveLength(1);
  });

  it("leaves the lock unset with no warnings when absent", () => {
    const config = resolveConfigFromRaw({}, dataDir);
    expect(config.lockedEffortLevel).toBeUndefined();
    expect(config.lockedEffortLevelWarnings).toEqual([]);
  });
});

describe("updateLocalModelSelection under a lockedEffortLevel", () => {
  let root: string;
  let dataDir: string;
  let configPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), "alran-locked-effort-write-"));
    dataDir = join(root, "profile");
    fs.mkdirSync(dataDir);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("ALRAN_DATA_DIR", dataDir);
    vi.stubEnv("__ALRAN_RUNTIME_MANAGED", "0");
    resetConfig();
    setLegacyByokProviderMigrationEnabled(false);
    setManagedPresetBaseUrlSyncEnabled(false);
    configPath = getConfigPath();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetConfig();
    setLegacyByokProviderMigrationEnabled(true);
    setManagedPresetBaseUrlSyncEnabled(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects a conflicting effort write, names lockedEffortLevel, and persists nothing", async () => {
    const source = yaml.dump({
      lockedEffortLevel: "high",
      defaultModelThinking: { effort: "high" },
    });
    fs.writeFileSync(configPath, source);

    await expect(
      updateLocalModelSelection({
        modelKey: "alran/synthetic-model",
        thinking: { effort: "low" },
      }),
    ).rejects.toThrow(/lockedEffortLevel/);

    expect(fs.readFileSync(configPath, "utf8")).toBe(source);
  });

  it("allows writing the locked effort itself", async () => {
    fs.writeFileSync(configPath, yaml.dump({ lockedEffortLevel: "high" }));

    await updateLocalModelSelection({
      modelKey: "alran/synthetic-model",
      thinking: { effort: "high" },
    });

    const saved = yaml.load(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(saved.defaultModelThinking).toEqual({ effort: "high" });
    expect(saved.lockedEffortLevel).toBe("high");
  });

  it("allows clearing effort (no thinking) under a lock — model-only writes still work", async () => {
    fs.writeFileSync(configPath, yaml.dump({ lockedEffortLevel: "high" }));

    const { config } = await updateLocalModelSelection({
      modelKey: "custom/synthetic-model",
    });

    expect(config.defaultModel).toBe("custom/synthetic-model");
    expect(config.defaultModelThinking).toBeUndefined();
    expect(config.lockedEffortLevel).toBe("high");
  });

  it("without a lock, a conflicting-looking write persists as today (byte-identical behavior)", async () => {
    fs.writeFileSync(configPath, yaml.dump({ defaultModelThinking: { effort: "low" } }));

    await updateLocalModelSelection({
      modelKey: "alran/synthetic-model",
      thinking: { effort: "xhigh" },
    });

    const saved = yaml.load(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(saved.defaultModelThinking).toEqual({ effort: "xhigh" });
  });

  it("an invalid (empty) lock does not block writes", async () => {
    fs.writeFileSync(configPath, "lockedEffortLevel: \"  \"\n");

    await updateLocalModelSelection({
      modelKey: "alran/synthetic-model",
      thinking: { effort: "low" },
    });

    const saved = yaml.load(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(saved.defaultModelThinking).toEqual({ effort: "low" });
  });
});
