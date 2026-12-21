import { describe, expect, it, beforeEach } from 'vitest';
import type { RuntimeTool } from '@alran/agent-core/tools';
import {
  planMcpDisclosure,
  type McpDisclosureOptions,
  type McpToolEntry,
} from '@alran/agent-tools';

import {
  applyMcpDisclosureWindow,
  forgetAllMcpDisclosureWindowsForTest,
} from './mcp-tool-disclosure-window.js';

const options: McpDisclosureOptions = {
  enabled: true,
  modelWhitelist: ['*'],
  thresholdPct: 0.15,
  minDeferCount: 5,
  topKDefault: 5,
  topKMax: 20,
  systemHint: true,
  maxSchemaTextLen: 4096,
};
const model = { provider: 'test', id: 'model', contextWindow: 128_000 };

function entry(
  name: string,
  description = `${name} description`,
): McpToolEntry {
  const tool = {
    def: {
      name,
      description,
      schema: { type: 'object', properties: { value: { type: 'string' } } },
    },
    impl: {
      execute: async () => ({
        content: [{ type: 'text', text: `executed ${name}` }],
      }),
    },
  } as unknown as RuntimeTool;
  return { tool, source: 'configured', serverName: 'test-server' };
}

function buildPlan(entries: readonly McpToolEntry[]) {
  return planMcpDisclosure({ entries, model, options });
}

describe('MCP tool disclosure session window', () => {
  beforeEach(() => forgetAllMcpDisclosureWindowsForTest());

  it('holds newly added inline tools until the history is compacted', () => {
    const first = entry('mcp__test__first');
    applyMcpDisclosureWindow({
      sessionId: 'session-add',
      entries: [first],
      plan: buildPlan([first]),
      options,
      model,
      history: [],
      ptc: false,
    });

    const second = entry('mcp__test__second');
    const next = applyMcpDisclosureWindow({
      sessionId: 'session-add',
      entries: [first, second],
      plan: buildPlan([first, second]),
      options,
      model,
      history: [],
      ptc: false,
    });

    expect(next.changesHeld).toBe(true);
    expect(next.plan.deferred).toBe(false);
    expect(next.plan.inlineTools.map((tool) => tool.def.name)).toEqual([
      'mcp__test__first',
    ]);
  });

  it('keeps the previous schema but refuses execution after a definition changes', async () => {
    const original = entry('mcp__test__schema', 'original definition');
    applyMcpDisclosureWindow({
      sessionId: 'session-change',
      entries: [original],
      plan: buildPlan([original]),
      options,
      model,
      history: [],
      ptc: false,
    });

    const changed = entry('mcp__test__schema', 'changed definition');
    const next = applyMcpDisclosureWindow({
      sessionId: 'session-change',
      entries: [changed],
      plan: buildPlan([changed]),
      options,
      model,
      history: [],
      ptc: false,
    });
    const frozen = next.plan.inlineTools[0]!;

    expect(next.changesHeld).toBe(true);
    expect(frozen.def.description).toBe('original definition');
    await expect(frozen.impl.execute({} as never, {} as never)).rejects.toThrow(
      'context compaction before retrying',
    );
  });

  it('admits new and changed declarations after a committed compaction summary', () => {
    const original = entry('mcp__test__before');
    applyMcpDisclosureWindow({
      sessionId: 'session-compact',
      entries: [original],
      plan: buildPlan([original]),
      options,
      model,
      history: [],
      ptc: false,
    });

    const after = entry('mcp__test__after');
    const history = [
      {
        role: 'compactionSummary',
        summary: 'new compacted context',
      } as unknown as never,
    ];
    const next = applyMcpDisclosureWindow({
      sessionId: 'session-compact',
      entries: [after],
      plan: buildPlan([after]),
      options,
      model,
      history,
      ptc: false,
    });

    expect(next.changesHeld).toBe(false);
    expect(next.plan.inlineTools.map((tool) => tool.def.name)).toEqual([
      'mcp__test__after',
    ]);
  });

  it('opens a new window for a repeated summary with a new compaction timestamp', () => {
    const first = entry('mcp__test__first-generation');
    const summary = {
      role: 'compactionSummary',
      summary: 'same summary',
      timestamp: 100,
    };
    applyMcpDisclosureWindow({
      sessionId: 'session-repeated-summary',
      entries: [first],
      plan: buildPlan([first]),
      options,
      model,
      history: [summary] as unknown as never,
      ptc: false,
    });

    const second = entry('mcp__test__second-generation');
    const next = applyMcpDisclosureWindow({
      sessionId: 'session-repeated-summary',
      entries: [second],
      plan: buildPlan([second]),
      options,
      model,
      history: [{ ...summary, timestamp: 200 }] as unknown as never,
      ptc: false,
    });

    expect(next.changesHeld).toBe(false);
    expect(next.plan.inlineTools.map((tool) => tool.def.name)).toEqual([
      'mcp__test__second-generation',
    ]);
  });

  it('keeps Tool Search gateways stable if a deferred pool shrinks below its threshold', () => {
    const many = Array.from({ length: 65 }, (_, index) =>
      entry(`mcp__test__tool_${index}`),
    );
    const firstPlan = buildPlan(many);
    expect(firstPlan.deferred).toBe(true);
    applyMcpDisclosureWindow({
      sessionId: 'session-deferred',
      entries: many,
      plan: firstPlan,
      options,
      model,
      history: [],
      ptc: false,
    });

    const remaining = [many[0]!];
    const next = applyMcpDisclosureWindow({
      sessionId: 'session-deferred',
      entries: remaining,
      plan: buildPlan(remaining),
      options,
      model,
      history: [],
      ptc: false,
    });

    expect(next.plan.deferred).toBe(true);
    if (!next.plan.deferred) throw new Error('expected the deferred plan');
    expect(next.plan.deferredRegistry.size).toBe(1);
    expect(next.plan.index.size).toBe(1);
  });
});
