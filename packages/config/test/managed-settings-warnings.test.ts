import { describe, expect, it } from "vitest";
import { resolveConfigFromRaw, validateManagedSettings } from "../src/config.js";

const dataDir = "/tmp/alran-managed-settings-warnings-test";

describe("validateManagedSettings", () => {
  it("warns, naming the key, on a mistyped enum value", () => {
    const { warnings } = validateManagedSettings({ permissionMode: "alwayss" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.key).toBe("permissionMode");
    expect(warnings[0]?.reason).toContain("permissionMode");
  });

  it.each([
    ["cuBackend", "nativ"],
    ["autoUpdateChannel", "latests"],
    ["alranModelSource", "tokens"],
    ["logLevel", 42],
  ])("warns on an invalid %s value", (key, value) => {
    const { warnings } = validateManagedSettings({ [key]: value });
    expect(warnings.some((warning) => warning.key === key)).toBe(true);
  });

  it("reuses the lockedEffortLevel validity rule for an invalid lock value", () => {
    const { warnings } = validateManagedSettings({ lockedEffortLevel: "  " });
    expect(warnings).toEqual([
      expect.objectContaining({ key: "lockedEffortLevel" }),
    ]);
    expect(warnings[0]?.reason).toContain("non-empty string");
  });

  it("warns on unknown keys, including mistyped upstream-style keys", () => {
    for (const key of ["maxEffortLevel", "forceLoginMethod", "effortLevel"]) {
      const { warnings } = validateManagedSettings({ [key]: "high" });
      expect(warnings).toEqual([expect.objectContaining({ key })]);
      expect(warnings[0]?.reason).toContain(key);
    }
  });

  it.each([
    // Honored by shipped readers that parse config.yaml directly, so a
    // warning would falsely claim the key is ignored.
    ["subagents", { maxConcurrent: 4 }],
    ["web", { port: 4747 }],
    // A marker the BYOK migration itself writes into the user's config.
    ["migrations", { byok_legacy_provider_to_custom_provider_v1: { version: 1 } }],
  ])("does not warn on the honored %s key", (key, value) => {
    const { warnings } = validateManagedSettings({ [key]: value });
    expect(warnings).toEqual([]);
  });

  it("returns no warnings for valid settings", () => {
    const { warnings } = validateManagedSettings({
      lockedEffortLevel: "high",
      permissionMode: "auto",
      cuBackend: "native",
      autoUpdateChannel: "stable",
      alranModelSource: "token_plan",
      logLevel: "info",
      defaultModel: "alran/Alran-M3.1",
    });
    expect(warnings).toEqual([]);
  });

  it.each([null, undefined, "settings", 42, ["permissionMode"]])(
    "never throws and warns nothing for non-object settings (%s)",
    (settings) => {
      expect(() => validateManagedSettings(settings)).not.toThrow();
      expect(validateManagedSettings(settings)).toEqual({ warnings: [] });
    },
  );
});

describe("managedSettingsWarnings in resolveConfigFromRaw", () => {
  it("surfaces mistyped and unknown keys without changing resolution", () => {
    const config = resolveConfigFromRaw(
      { permissionMode: "alwayss", maxEffortLevel: "high" },
      dataDir,
    );
    expect(config.permissionMode).toBe("auto");
    expect(config.managedSettingsWarnings.map((warning) => warning.key).sort()).toEqual([
      "maxEffortLevel",
      "permissionMode",
    ]);
  });

  it("is empty for valid settings", () => {
    const config = resolveConfigFromRaw({ permissionMode: "off" }, dataDir);
    expect(config.permissionMode).toBe("off");
    expect(config.managedSettingsWarnings).toEqual([]);
  });
});
