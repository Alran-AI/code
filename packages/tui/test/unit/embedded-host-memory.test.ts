import { describe, expect, it } from 'vitest';

import { projectEmbeddedRuntimeConfig } from '../../src/runtime/embedded-host.js';

type EmbeddedRuntimeConfig = Parameters<typeof projectEmbeddedRuntimeConfig>[0];

function configWithMemory(enabled: boolean): EmbeddedRuntimeConfig {
  return {
    review: { modeSource: 'default' },
    beta: {},
    memory: { enabled, proactive: false },
    promptSuggestion: { enabled: false },
  } as unknown as EmbeddedRuntimeConfig;
}

describe('embedded TUI Memory policy', () => {
  it('keeps native Agent Memory enabled when the user has not opted out', () => {
    const projected = projectEmbeddedRuntimeConfig(configWithMemory(true), {
      isInternalBuild: false,
    });

    expect(projected.memory?.enabled).toBe(true);
  });

  it('respects an explicit memory.enabled=false opt-out', () => {
    const projected = projectEmbeddedRuntimeConfig(configWithMemory(false), {
      isInternalBuild: false,
    });

    expect(projected.memory?.enabled).toBe(false);
  });
});
