import { describe, expect, it } from 'vitest';

import { LINK_CONFIG_DEFAULTS, parseLinkConfig } from '../src/index.js';

describe('parseLinkConfig', () => {
  it('defaults to an enabled Link with no overrides', () => {
    expect(parseLinkConfig(undefined).config).toEqual(LINK_CONFIG_DEFAULTS);
    expect(parseLinkConfig({}).config).toEqual(LINK_CONFIG_DEFAULTS);
    expect(parseLinkConfig('nope').warnings).toEqual(['link: must be a mapping; using defaults']);
  });

  it('reads the documented link fields', () => {
    const { config, warnings } = parseLinkConfig({
      enabled: false,
      name: 'my-agent',
      inbound: 'hold',
      idleNoticeAfterMinutes: 60,
      peerJoinNotice: false,
    });
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      enabled: false,
      name: 'my-agent',
      inbound: 'hold',
      idleNoticeAfterMinutes: 60,
      peerJoinNotice: false,
    });
  });

  it('keeps idleNoticeAfterMinutes unset when absent', () => {
    const { config } = parseLinkConfig({});
    expect(config.idleNoticeAfterMinutes).toBeUndefined();
  });

  it('clamps idleNoticeAfterMinutes to the 24-hour (1440 minute) cap and rounds it', () => {
    expect(parseLinkConfig({ idleNoticeAfterMinutes: 5000 }).config.idleNoticeAfterMinutes).toBe(
      1440,
    );
    expect(parseLinkConfig({ idleNoticeAfterMinutes: 90.4 }).config.idleNoticeAfterMinutes).toBe(
      90,
    );
  });

  it('warns and ignores an invalid idleNoticeAfterMinutes, naming the real default', () => {
    for (const raw of [0, -5, '60', Number.NaN, null]) {
      const { config, warnings } = parseLinkConfig({ idleNoticeAfterMinutes: raw });
      expect(config.idleNoticeAfterMinutes).toBeUndefined();
      expect(warnings).toEqual([
        'link.idleNoticeAfterMinutes must be a positive number; using default (720, i.e. 12 hours)',
      ]);
    }
  });

  it('warns on invalid enabled, inbound and peerJoinNotice without failing', () => {
    const { config, warnings } = parseLinkConfig({
      enabled: 'yes',
      inbound: 'maybe',
      peerJoinNotice: 'true',
    });
    expect(config.enabled).toBe(true);
    expect(config.inbound).toBeUndefined();
    expect(config.peerJoinNotice).toBeUndefined();
    expect(warnings).toHaveLength(3);
  });
});