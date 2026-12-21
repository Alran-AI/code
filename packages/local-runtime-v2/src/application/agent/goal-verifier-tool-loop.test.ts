import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { VERIFIER_READ_ONLY_TOOLS } from '@alran/goal';

import { runEvaluatorWithToolLoop } from './goal-evaluator-verifier.js';

describe('Goal evaluator tool loop', () => {
  let temporaryRoot: string;
  let workspaceRoot: string;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'goal-evaluator-loop-'));
    workspaceRoot = path.join(temporaryRoot, 'workspace');
    await mkdir(path.join(workspaceRoot, 'src'), { recursive: true });
    await writeFile(path.join(workspaceRoot, 'src', 'index.ts'), 'export const answer = 42;\n');
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('keeps assistant tool calls paired with results and applies the payload transform on every request', async () => {
    const toolCallMessage = {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-read-1',
          name: 'read_file',
          arguments: { path: 'src/index.ts' },
        },
      ],
      stopReason: 'toolUse',
      timestamp: 1,
    } as unknown as AssistantMessage;
    const finalMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '{"verdict":"met","reason":"The file contains the expected value."}' }],
      stopReason: 'stop',
      timestamp: 2,
    } as unknown as AssistantMessage;

    const calls: Array<{
      readonly request: { readonly messages: readonly unknown[]; readonly tools: readonly unknown[] };
      readonly options: { readonly onPayload?: unknown };
    }> = [];
    const streamFn = vi.fn(async (
      _model: unknown,
      request: { readonly messages: readonly unknown[]; readonly tools: readonly unknown[] },
      options: { readonly onPayload?: unknown },
    ) => {
      calls.push({ request, options });
      const message = calls.length === 1 ? toolCallMessage : finalMessage;
      return { result: async () => message };
    });
    const llm = {
      model: { contextWindow: 32_000 },
      streamFn,
    } as unknown as Parameters<typeof runEvaluatorWithToolLoop>[0]['llm'];
    const payloadTransform = vi.fn((payload: unknown) => payload);
    const signal = new AbortController().signal;

    const result = await runEvaluatorWithToolLoop({
      callInput: {
        maxTokens: 512,
        timeoutMs: 5_000,
        signal,
        tools: VERIFIER_READ_ONLY_TOOLS,
      } as unknown as Parameters<typeof runEvaluatorWithToolLoop>[0]['callInput'],
      llm,
      tools: VERIFIER_READ_ONLY_TOOLS,
      systemPrompt: 'Verify the deliverable.',
      userPrompt: 'Check src/index.ts.',
      workspaceRoot,
      requestPayloadTransform: payloadTransform as never,
    });

    expect(result.text).toContain('"verdict":"met"');
    expect(streamFn).toHaveBeenCalledTimes(2);
    expect(calls[0]?.options.onPayload).toBe(payloadTransform);
    expect(calls[1]?.options.onPayload).toBe(payloadTransform);

    const secondHistory = calls[1]?.request.messages ?? [];
    expect(secondHistory).toHaveLength(3);
    expect(secondHistory[1]).toBe(toolCallMessage);
    expect(secondHistory[2]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'call-read-1',
      toolName: 'read_file',
      isError: false,
    });
    const toolResult = secondHistory[2] as {
      readonly content: readonly { readonly text?: string }[];
    };
    expect(toolResult.content[0]?.text).toContain('export const answer = 42;');
  });
});
