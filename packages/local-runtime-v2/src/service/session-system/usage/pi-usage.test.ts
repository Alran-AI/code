import { describe, expect, it } from 'vitest';

import { recordCommittedPiUsage, summarizeCommittedPiGoalUsage } from './pi-usage.js';

describe('third-party assistant usage normalization', () => {
  it('normalizes OpenAI chat usage and subtracts cached prompt tokens from fresh input', () => {
    expect(
      summarizeCommittedPiGoalUsage([
        {
          role: 'assistant',
          usage: {
            prompt_tokens: 120,
            completion_tokens: 18,
            prompt_tokens_details: { cached_tokens: 90 },
            completion_tokens_details: { reasoning_tokens: 6 },
          },
        },
      ]),
    ).toEqual({ tokens: 54, incomplete: false });
  });

  it('normalizes OpenAI Responses aliases and nested cache details', () => {
    expect(
      summarizeCommittedPiGoalUsage([
        {
          type: 'assistant',
          usage: {
            input_tokens: 150,
            output_tokens: 25,
            input_tokens_details: { cached_tokens: 100 },
          },
        },
      ]),
    ).toEqual({ tokens: 75, incomplete: false });
  });

  it('keeps Anthropic fresh input separate from cache-read and cache-creation counters', () => {
    expect(
      summarizeCommittedPiGoalUsage([
        {
          role: 'assistant',
          usage: {
            input_tokens: 20,
            output_tokens: 10,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 40,
          },
        },
      ]),
    ).toEqual({ tokens: 30, incomplete: false });
  });

  it('supports normalized camel-case counters and nested usage envelopes', () => {
    expect(
      summarizeCommittedPiGoalUsage([
        {
          role: 'assistant',
          response: {
            usage: {
              inputTokens: '32',
              outputTokens: '8',
              cache: { read: '16', write: '4' },
              reasoningTokens: '3',
            },
          },
        },
      ]),
    ).toEqual({ tokens: 43, incomplete: false });
  });

  it('records normalized provider usage, pricing cost, timestamp and the committed turn id', async () => {
    const rows: Array<Record<string, unknown>> = [];
    const recorded = await recordCommittedPiUsage({
      store: { append: async (row) => { rows.push(row); } },
      session: { sessionId: 'session-1', agentName: 'agent-1' },
      turnId: 'turn-1',
      model: 'custom_provider:relay/vendor/model',
      nowMs: () => 1,
      messages: [
        {
          role: 'assistant',
          timestamp: '2026-12-06T12:00:00.000Z',
          usage: {
            prompt_tokens: 110,
            prompt_tokens_details: { cached_tokens: 90 },
            completion_tokens: 12,
            cost_usd: 0.00042,
          },
        },
      ],
    });

    expect(recorded).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'session-1',
      turnId: 'turn-1',
      model: 'custom_provider:relay/vendor/model',
      inputTokens: 20,
      outputTokens: 12,
      cacheReadTokens: 90,
      cacheWriteTokens: 0,
      costUsd: 0.00042,
      ts: Date.parse('2026-12-06T12:00:00.000Z'),
    });
  });
});
