import { Buffer } from 'node:buffer';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { projectAgentMessagesForModel } from '@alran/agent-core/pi-turn-runner';
import { createDefaultTokenEstimator } from '@alran/context-manager';

import { jsonBytesOver } from '../../json-size.js';
import type { ContextFootprint, PairedContextFootprint } from '../algorithm/tool-trim-admission.js';
import type { ContextUsageAnchorKey, ContextUsageAnchorState } from './usage-anchor.js';

interface LocalContextFootprintOptions {
  readonly model: Model<Api>;
  readonly systemPrompt?: string;
  readonly tools?: readonly unknown[];
  readonly usageAnchor?: {
    readonly state: ContextUsageAnchorState;
    readonly key: ContextUsageAnchorKey;
    readonly historyEpoch: number;
  };
}

export interface MeasuredContextFootprint extends ContextFootprint {
  /** Whether the request is at most this large. Much cheaper than reading `serializedBytes`. */
  fitsBytes(limit: number): boolean;
}

export interface LocalContextFootprintMeasurer {
  measure(messages: readonly AgentMessage[]): MeasuredContextFootprint;
  measurePair(input: {
    readonly beforeMessages: readonly AgentMessage[];
    readonly afterMessages: readonly AgentMessage[];
  }): PairedContextFootprint;
}

export function createLocalContextFootprintMeasurer(
  options: LocalContextFootprintOptions,
): LocalContextFootprintMeasurer {
  const tools = options.tools ?? [];
  const estimator = createDefaultTokenEstimator();
  const fixedMessages = [
    ...(options.systemPrompt ? [textMessage(options.systemPrompt)] : []),
    ...(tools.length > 0 ? [textMessage(strictStringify(tools))] : []),
  ];
  const fixedTokens = estimator.estimateMessages(fixedMessages);

  const footprintOf = (inputTokens: number, request: object): MeasuredContextFootprint => {
    validateCount(inputTokens);
    let serializedBytes: number | undefined;
    return {
      inputTokens,
      get serializedBytes() {
        serializedBytes ??= Buffer.byteLength(strictStringify(request), 'utf8');
        return serializedBytes;
      },
      fitsBytes: (limit) =>
        serializedBytes === undefined
          ? jsonBytesOver(request, limit) === undefined
          : serializedBytes <= limit,
    };
  };

  const measureFresh = (messages: readonly AgentMessage[]) => {
    const projected = projectAgentMessagesForModel(messages, options.model).messages;
    const inputTokens = fixedTokens + estimator.estimateMessages(projected);
    const request = { systemPrompt: options.systemPrompt ?? '', tools, messages: projected };
    return { inputTokens, request };
  };

  const measureExactly = (messages: readonly AgentMessage[]): ContextFootprint => {
    const { inputTokens, request } = measureFresh(messages);
    const { serializedBytes } = footprintOf(inputTokens, request);
    return { inputTokens, serializedBytes };
  };

  const measure = (messages: readonly AgentMessage[]): MeasuredContextFootprint => {
    const { inputTokens, request } = measureFresh(messages);
    const match = options.usageAnchor?.state.resolve({
      key: options.usageAnchor.key,
      historyEpoch: options.usageAnchor.historyEpoch,
      messages,
    });
    if (!match) return footprintOf(inputTokens, request);
    const trailing = projectAgentMessagesForModel(match.trailingMessages, options.model).messages;
    const hintTokens = match.absoluteTokens + estimator.estimateMessages(trailing);
    validateCount(hintTokens);
    return footprintOf(Math.max(inputTokens, hintTokens), request);
  };

  return {
    measure,
    measurePair: ({ beforeMessages, afterMessages }) => ({
      before: measureExactly(beforeMessages),
      after: measureExactly(afterMessages),
    }),
  };
}

function textMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: 0 };
}

function strictStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('value is undefined');
    return serialized;
  } catch (cause) {
    throw new TypeError('Context footprint input must be JSON serializable.', { cause });
  }
}

function validateCount(count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TypeError('Context footprint must contain non-negative safe integers.');
  }
}
