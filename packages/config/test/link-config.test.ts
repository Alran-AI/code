import { describe, expect, it } from "vitest";
import {
  LINK_CONFIG_DEFAULTS,
  parseLinkConfig,
} from "../src/link-config.js";

describe("link config (`link:` in config.yaml)", () => {
  it("defaults to enabled Link with no warnings when nothing is set", () => {
    for (const raw of [undefined, null, {}]) {
      const { config, warnings } = parseLinkConfig(raw);
      expect(warnings).toEqual([]);
      expect(config).toEqual(LINK_CONFIG_DEFAULTS);
      expect(config.enabled).toBe(true);
    }
  });

  it("warns and keeps the defaults for a section that is not a mapping", () => {
    for (const raw of ["link", true, 42, ["enabled"]]) {
      const { config, warnings } = parseLinkConfig(raw);
      expect(config).toEqual(LINK_CONFIG_DEFAULTS);
      expect(warnings).toEqual(["link: must be a mapping; using defaults"]);
    }
  });

  it("reads the master switch and warns on a non-boolean", () => {
    expect(parseLinkConfig({ enabled: false }).config.enabled).toBe(false);
    const { config, warnings } = parseLinkConfig({ enabled: "yes" });
    expect(config.enabled).toBe(true);
    expect(warnings).toEqual(["link.enabled must be a boolean; using default (true)"]);
  });

  it("trims the display name and caps it at 64 characters", () => {
    expect(parseLinkConfig({ name: "  my-agent  " }).config.name).toBe("my-agent");
    expect(parseLinkConfig({ name: "x".repeat(80) }).config.name).toHaveLength(64);
  });

  it("warns on an empty or non-string display name", () => {
    for (const name of ["", "   ", 42]) {
      const { config, warnings } = parseLinkConfig({ name });
      expect(config.name).toBeUndefined();
      expect(warnings).toEqual(["link.name must be a non-empty string; ignored"]);
    }
  });

  it("accepts the three inbound policies and warns otherwise", () => {
    for (const inbound of ["accept", "hold", "refuse"] as const) {
      expect(parseLinkConfig({ inbound }).config.inbound).toBe(inbound);
    }
    const { config, warnings } = parseLinkConfig({ inbound: "ignore" });
    expect(config.inbound).toBeUndefined();
    expect(warnings).toEqual(["link.inbound must be one of accept, hold, refuse; using default"]);
  });

  it("reads idleNoticeAfterMinutes as whole minutes and clamps to 24 h", () => {
    expect(parseLinkConfig({ idleNoticeAfterMinutes: 30 }).config.idleNoticeAfterMinutes).toBe(30);
    expect(parseLinkConfig({ idleNoticeAfterMinutes: 1440 }).config.idleNoticeAfterMinutes).toBe(
      1440,
    );
    expect(parseLinkConfig({ idleNoticeAfterMinutes: 5000 }).config.idleNoticeAfterMinutes).toBe(
      1440,
    );
  });

  it("leaves idleNoticeAfterMinutes unset by default so the link package decides", () => {
    // The effective default (12 h) lives in @alran/link; the config layer must
    // not bake in a second copy that could drift.
    expect(parseLinkConfig({}).config.idleNoticeAfterMinutes).toBeUndefined();
  });

  it("warns on invalid idle-notice values instead of guessing", () => {
    for (const value of [0, -5, 1.5, "30", true, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { config, warnings } = parseLinkConfig({ idleNoticeAfterMinutes: value });
      expect(config.idleNoticeAfterMinutes).toBeUndefined();
      expect(warnings).toEqual([
        "link.idleNoticeAfterMinutes must be a whole number of minutes above 0; using the default (12 h)",
      ]);
    }
  });

  it("reads the peer join notice switch and warns on a non-boolean", () => {
    expect(parseLinkConfig({ peerJoinNotice: false }).config.peerJoinNotice).toBe(false);
    const { config, warnings } = parseLinkConfig({ peerJoinNotice: "yes" });
    expect(config.peerJoinNotice).toBeUndefined();
    expect(warnings).toEqual(["link.peerJoinNotice must be a boolean; using default (true)"]);
  });
});