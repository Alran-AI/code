import { describe, expect, it, vi } from 'vitest';

const capabilityMocks = vi.hoisted(() => ({
  createHostedAgentCapabilities: vi.fn(),
}));

vi.mock('../../src/api/hosted-agent-capabilities.js', () => capabilityMocks);

import {
  createHostedCapabilities,
  isCliRestrictedRuntime,
} from '../../src/api/hosted-agent-capability-factory.js';
import type { HostedAgentCapabilitiesHost } from '../../src/api/hosted-agent-capabilities.js';

describe('embedded CLI capability policy', () => {
  it('keeps filesystem Memory available while restricting scheduler-owned capabilities', () => {
    const host = {} as HostedAgentCapabilitiesHost;
    capabilityMocks.createHostedAgentCapabilities.mockReturnValue({} as never);

    createHostedCapabilities(host, 'tui', true, 'cli');

    expect(capabilityMocks.createHostedAgentCapabilities).toHaveBeenCalledTimes(1);
    const [passedHost, restrictions] =
      capabilityMocks.createHostedAgentCapabilities.mock.calls[0] as [
        HostedAgentCapabilitiesHost,
        Record<string, unknown>,
      ];

    expect(passedHost).toBe(host);
    expect(restrictions).toMatchObject({
      disableCron: true,
      disableComputerUse: true,
      disableAlran: true,
      disabledBuiltinSkillNames: ['alran-doctor', 'plugin-creator'],
      resumeCodexAvailable: true,
    });
    expect(restrictions).not.toHaveProperty('disableMemory');
  });

  it('only treats embedded CLI/TUI owners as restricted runtimes', () => {
    expect(isCliRestrictedRuntime('tui', true)).toBe(true);
    expect(isCliRestrictedRuntime('cli', true)).toBe(true);
    expect(isCliRestrictedRuntime('tui', false)).toBe(false);
    expect(isCliRestrictedRuntime('electron', true)).toBe(false);
  });
});
