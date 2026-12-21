import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getConfig,
  getConfigPath,
  resetConfig,
  resolveConfigFromRaw,
  setLegacyByokProviderMigrationEnabled,
  setManagedPresetBaseUrlSyncEnabled,
} from "../src/config.js";

const dataDirForResolve = "/tmp/alran-config-io-guard-test";
const secret = "synthetic-io-guard-secret-must-not-leak";

describe("resolveConfigFromRaw: invalid value types never crash", () => {
  it("falls back per key for wrong-typed known keys", () => {
    const config = resolveConfigFromRaw(
      {
        outputStyle: 42,
        lockedEffortLevel: {},
        permissionMode: { mode: "off" },
        logLevel: 42,
        defaultModel: 42,
        defaultLightModel: ["model"],
        cuBackend: [],
        autoUpdateChannel: 7,
        devPort: "not-a-port",
        logRetentionDays: "many",
      },
      dataDirForResolve,
    );
    expect(config.outputStyle).toBe("default");
    expect(config.lockedEffortLevel).toBeUndefined();
    expect(config.lockedEffortLevelWarnings).toHaveLength(1);
    expect(config.permissionMode).toBe("auto");
    expect(config.logLevel).toBe("info");
    expect(config.defaultModel).toBeUndefined();
    expect(config.defaultLightModel).toBeUndefined();
    expect(config.cuBackend).toBe("native");
    expect(config.autoUpdateChannel).toBe("latest");
    expect(config.managedSettingsWarnings.map((w) => w.key)).toEqual(
      expect.arrayContaining([
        "outputStyle",
        "lockedEffortLevel",
        "permissionMode",
        "logLevel",
        "defaultModel",
        "defaultLightModel",
        "cuBackend",
        "autoUpdateChannel",
        "devPort",
        "logRetentionDays",
      ]),
    );
  });

  it("falls back to lifecycle defaults instead of throwing on an inverted lifecycle", () => {
    const config = resolveConfigFromRaw(
      { skillEvolve: { lifecycle: { staleThresholdDays: 30, archiveThresholdDays: 15 } } },
      dataDirForResolve,
    );
    expect(config.skillEvolve.lifecycle).toEqual({
      staleThresholdDays: 15,
      archiveThresholdDays: 30,
    });
    expect(config.managedSettingsWarnings.map((w) => w.key)).toContain("skillEvolve");
  });

  it("keeps valid values byte-for-byte (no behavior change)", () => {
    const config = resolveConfigFromRaw(
      {
        outputStyle: "concise",
        permissionMode: "off",
        logLevel: "debug",
        lockedEffortLevel: "high",
        skillEvolve: { lifecycle: { staleThresholdDays: 5, archiveThresholdDays: 9 } },
      },
      dataDirForResolve,
    );
    expect(config.outputStyle).toBe("concise");
    expect(config.permissionMode).toBe("off");
    expect(config.logLevel).toBe("debug");
    expect(config.lockedEffortLevel).toBe("high");
    expect(config.skillEvolve.lifecycle).toEqual({
      staleThresholdDays: 5,
      archiveThresholdDays: 9,
    });
    expect(config.managedSettingsWarnings).toEqual([]);
  });
});

describe("getConfig: unreadable config file is never overwritten", () => {
  let root: string;
  let dataDir: string;
  let configPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), "alran-config-io-guard-"));
    dataDir = join(root, "profile");
    fs.mkdirSync(dataDir);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("ALRAN_DATA_DIR", dataDir);
    vi.stubEnv("__ALRAN_RUNTIME_MANAGED", "0");
    resetConfig();
    setLegacyByokProviderMigrationEnabled(false);
    setManagedPresetBaseUrlSyncEnabled(false);
    configPath = getConfigPath();
    expect(configPath).toBe(join(dataDir, "config.yaml"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetConfig();
    setLegacyByokProviderMigrationEnabled(true);
    setManagedPresetBaseUrlSyncEnabled(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("loads a file containing invalid value types without throwing", () => {
    fs.writeFileSync(
      configPath,
      [
        "outputStyle: 42",
        "lockedEffortLevel: {}",
        "permissionMode: off",
        "logLevel: info",
        "skillEvolve:",
        "  lifecycle:",
        "    staleThresholdDays: 30",
        "    archiveThresholdDays: 15",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const before = fs.readFileSync(configPath, "utf8");
    const config = getConfig();
    expect(config.outputStyle).toBe("default");
    expect(config.permissionMode).toBe("off");
    expect(config.skillEvolve.lifecycle).toEqual({
      staleThresholdDays: 15,
      archiveThresholdDays: 30,
    });
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });

  it("returns defaults without writing when the config path is a directory (EISDIR)", () => {
    // Root ignores mode bits, so chmod 000 is not a reliable read failure;
    // a directory where the file belongs fails every read for any uid.
    fs.mkdirSync(configPath);
    const config = getConfig();
    expect(config.permissionMode).toBe("auto");
    expect(config.managedSettingsWarnings.map((w) => w.key)).toContain("config");
    expect(fs.statSync(configPath).isDirectory()).toBe(true);
    expect(fs.readdirSync(dataDir)).toEqual(["config.yaml"]);
  });

  it("returns defaults without writing on a transient read I/O error (EIO)", () => {
    const document = "permissionMode: off\nlogLevel: debug\n";
    fs.writeFileSync(configPath, document, { mode: 0o600 });
    const beforeStat = fs.statSync(configPath);
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
      if (args[0] === configPath) {
        const err = new Error(`synthetic EIO ${secret}`) as Error & { code?: string };
        err.code = "EIO";
        throw err;
      }
      return (originalRead as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readFileSync);
    let config;
    try {
      config = getConfig();
    } finally {
      vi.restoreAllMocks();
    }
    expect(config?.permissionMode).toBe("auto");
    expect(config?.managedSettingsWarnings.map((w) => w.key)).toContain("config");
    expect(JSON.stringify(config?.managedSettingsWarnings)).not.toContain(secret);
    expect(fs.readFileSync(configPath, "utf8")).toBe(document);
    expect(fs.statSync(configPath).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("returns defaults without writing when the YAML is unparseable", () => {
    const document = "permissionMode: [unclosed\n\t- bad: {";
    fs.writeFileSync(configPath, document, { mode: 0o600 });
    const beforeStat = fs.statSync(configPath);
    const config = getConfig();
    expect(config.permissionMode).toBe("auto");
    expect(config.managedSettingsWarnings.map((w) => w.key)).toContain("config");
    expect(fs.readFileSync(configPath, "utf8")).toBe(document);
    expect(fs.statSync(configPath).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("still creates managed defaults when the file is genuinely missing", () => {
    vi.stubEnv("__ALRAN_RUNTIME_MANAGED", "1");
    getConfig();
    expect(fs.statSync(configPath).isFile()).toBe(true);
    expect(fs.readFileSync(configPath, "utf8")).toContain("defaultModel:");
  });

  it("still loads a valid config unchanged and without warnings", () => {
    fs.writeFileSync(configPath, "permissionMode: off\nlogLevel: debug\n", {
      mode: 0o600,
    });
    const config = getConfig();
    expect(config.permissionMode).toBe("off");
    expect(config.logLevel).toBe("debug");
    expect(config.managedSettingsWarnings).toEqual([]);
  });
});
