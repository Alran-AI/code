import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateLocalConfigFile } from "../src/config/update.js";

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(join(os.tmpdir(), "alran-rate-limit-update-"));
  vi.stubEnv("ALRAN_DATA_DIR", dataDir);
  vi.stubEnv("__ALRAN_RUNTIME_DATA_DIR", dataDir);
  vi.stubEnv("__ALRAN_RUNTIME_DISABLE_GIT_AUTO_CONFIG", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("rateLimit: config writer", () => {
  it("persists a dotted rateLimit.mode update", async () => {
    const { config } = await updateLocalConfigFile({ field: "rateLimit.mode", set: "once" });
    expect(config.rateLimit?.mode).toBe("once");
  });

  it("persists a whole rateLimit record and fills the reader defaults", async () => {
    const { config } = await updateLocalConfigFile({
      field: "rateLimit",
      set: { mode: "infinite", maxRetries: 10 },
    });
    expect(config.rateLimit).toMatchObject({ mode: "infinite", maxRetries: 10 });
  });

  it("persists an exact retry interval for infinite retries", async () => {
    const { config } = await updateLocalConfigFile({
      field: "rateLimit",
      set: { mode: "infinite", retryIntervalMs: 500, maxRetries: 0, maxElapsedMs: 0 },
    });
    expect(config.rateLimit).toMatchObject({
      mode: "infinite",
      retryIntervalMs: 500,
      maxRetries: 0,
      maxElapsedMs: 0,
    });
  });

  it("rejects a mode the runtime does not know", async () => {
    await expect(
      updateLocalConfigFile({ field: "rateLimit.mode", set: "forever" }),
    ).rejects.toThrow(/Invalid rateLimit\.mode/);
  });

  it("rejects a number outside the limits", async () => {
    await expect(
      updateLocalConfigFile({ field: "rateLimit", set: { maxRetries: 1_000_000 } }),
    ).rejects.toThrow(/Invalid rateLimit\.maxRetries/);
  });

  it("rejects retry intervals outside the supported range", async () => {
    await expect(
      updateLocalConfigFile({ field: "rateLimit", set: { retryIntervalMs: 50 } }),
    ).rejects.toThrow(/Invalid rateLimit\.retryIntervalMs/);
  });

  it("rejects keys the rateLimit block does not have", async () => {
    await expect(
      updateLocalConfigFile({ field: "rateLimit", set: { colour: "blue" } }),
    ).rejects.toThrow(/rateLimit\.colour/);
  });
});
