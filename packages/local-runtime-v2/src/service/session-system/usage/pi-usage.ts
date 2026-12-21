import type { SessionUsageInsert } from './repo/contract.js';
import type { SessionUsageStore } from './types.js';

export interface CommittedPiGoalUsageSummary {
  /** Fresh provider input, output, and reasoning tokens available on committed assistant messages. */
  readonly tokens: number;
  /** True when at least one committed assistant message omitted provider usage. */
  readonly incomplete: boolean;
}

/** Goal accounting counts every available fresh provider token, excluding cache counters. */
export function sumCommittedPiUsageTokens(messages: readonly unknown[]): number {
  return summarizeCommittedPiGoalUsage(messages).tokens;
}

/** Keep missing provider usage distinct from a trustworthy zero-cost turn. */
export function summarizeCommittedPiGoalUsage(
  messages: readonly unknown[],
): CommittedPiGoalUsageSummary {
  return messages.reduce<CommittedPiGoalUsageSummary>(
    (summary, message) => {
      if (!isAssistantMessage(message)) return summary;
      const usage = readAssistantUsage(message);
      if (!usage) return { ...summary, incomplete: true };
      const normalized = normalizePiUsage(usage);
      return {
        tokens:
          summary.tokens +
          normalized.inputTokens +
          normalized.outputTokens +
          normalized.reasoningTokens,
        incomplete: summary.incomplete,
      };
    },
    { tokens: 0, incomplete: false },
  );
}

export async function recordCommittedPiUsage(input: {
  readonly store: Pick<SessionUsageStore, 'append'>;
  readonly session: { readonly sessionId: string; readonly agentName: string };
  readonly turnId: string;
  readonly model?: string | null;
  readonly nowMs: () => number;
  readonly messages: readonly unknown[];
  readonly onFailure?: (failure: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly error: unknown;
  }) => void;
}): Promise<number> {
  let recorded = 0;
  try {
    for (const row of committedPiUsageRows(input)) {
      await input.store.append(row);
      recorded += 1;
    }
  } catch (error) {
    reportUsageFailure(input, error);
  }
  return recorded;
}

function committedPiUsageRows(input: {
  readonly session: { readonly sessionId: string; readonly agentName: string };
  readonly turnId: string;
  readonly model?: string | null;
  readonly nowMs: () => number;
  readonly messages: readonly unknown[];
}): readonly SessionUsageInsert[] {
  return input.messages.flatMap((message) => {
    const usage = readPiUsage(message);
    return usage
      ? [
          {
            sessionId: input.session.sessionId,
            agentName: input.session.agentName,
            frameworkType: 'pi-agent',
            turnId: input.turnId,
            model: input.model ?? null,
            ts: readTimestamp(message) ?? input.nowMs(),
            ...usage,
          },
        ]
      : [];
  });
}

function reportUsageFailure(
  input: {
    readonly session: { readonly sessionId: string };
    readonly turnId: string;
    readonly onFailure?: (failure: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly error: unknown;
    }) => void;
  },
  error: unknown,
): void {
  try {
    input.onFailure?.({
      sessionId: input.session.sessionId,
      turnId: input.turnId,
      error,
    });
  } catch {
    // Usage is a best-effort projection after the canonical history commit.
  }
}

type PiUsageShape = Readonly<Record<string, unknown>>;

interface NormalizedPiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

function readPiUsage(
  message: unknown,
):
  | (NormalizedPiUsage & { readonly costUsd: number | null; readonly raw: string | null })
  | undefined {
  const usage = readAssistantUsage(message);
  if (!usage) return undefined;
  const normalized = normalizePiUsage(usage);
  if (!hasUsage(normalized)) return undefined;
  return { ...normalized, costUsd: readCostUsd(usage), raw: safeJson(usage) };
}

function readAssistantUsage(message: unknown): PiUsageShape | undefined {
  if (!isAssistantMessage(message)) return undefined;
  const record = message as Record<string, unknown>;
  const response = asRecord(record['response']);
  const metadata = asRecord(record['metadata']);
  const providerMetadata = asRecord(record['providerMetadata'] ?? record['provider_metadata']);
  const candidates = [
    record['usage'],
    response?.['usage'],
    metadata?.['usage'],
    providerMetadata?.['usage'],
    ...Object.values(providerMetadata ?? {}).map((provider) => asRecord(provider)?.['usage']),
  ];
  return candidates.find(isRecord) as PiUsageShape | undefined;
}

function isAssistantMessage(message: unknown): message is object {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  return Reflect.get(message, 'role') === 'assistant' || Reflect.get(message, 'type') === 'assistant';
}

function normalizePiUsage(usage: PiUsageShape): NormalizedPiUsage {
  const piInput = numericField(usage, 'input');
  const inputAliasKey = [
    'inputTokens',
    'input_tokens',
    'prompt_tokens',
    'promptTokens',
  ].find((key) => numericField(usage, key) !== undefined);
  const inputAlias = inputAliasKey === undefined ? undefined : numericField(usage, inputAliasKey);
  const output =
    numericField(usage, 'output') ??
    firstNumericField(usage, ['outputTokens', 'output_tokens', 'completion_tokens', 'completionTokens']);
  const reasoning =
    numericField(usage, 'reasoning') ??
    firstNumericField(usage, ['reasoningTokens', 'reasoning_tokens']) ??
    nestedNumericField(usage, [
      ['completion_tokens_details', 'reasoning_tokens'],
      ['output_tokens_details', 'reasoning_tokens'],
    ]) ?? 0;
  const cacheRead =
    firstNumericField(usage, [
      'cacheRead', 'cache_read', 'cache_read_tokens', 'cache_read_input_tokens',
      'cached_input_tokens', 'prompt_cache_hit_tokens',
    ]) ??
    nestedNumericField(usage, [
      ['cache', 'read'],
      ['prompt_tokens_details', 'cached_tokens'],
      ['input_tokens_details', 'cached_tokens'],
    ]) ?? 0;
  const cacheWrite =
    firstNumericField(usage, [
      'cacheWrite', 'cache_write', 'cache_write_tokens',
      'cache_creation_input_tokens', 'cache_creation_tokens',
    ]) ??
    nestedNumericField(usage, [['cache', 'write']]) ?? 0;
  const total = firstNumericField(usage, ['totalTokens', 'total_tokens']);
  let input = piInput ?? inputAlias;
  const cachedInputDetails = nestedNumericField(usage, [
    ['input_tokens_details', 'cached_tokens'],
    ['prompt_tokens_details', 'cached_tokens'],
  ]);
  const inputIncludesCache =
    inputAliasKey === 'prompt_tokens' ||
    (inputAliasKey === 'input_tokens' && cachedInputDetails !== undefined);
  if (input === undefined && total !== undefined) {
    input = Math.max(0, total - (output ?? 0) - cacheRead - cacheWrite);
  } else if (input === undefined) {
    input = 0;
  }
  if (inputIncludesCache) input = Math.max(0, input - cacheRead);
  const outputTokens =
    output ?? (total === undefined ? 0 : Math.max(0, total - input - cacheRead - cacheWrite));
  return {
    inputTokens: input,
    outputTokens,
    reasoningTokens: reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function numericField(record: PiUsageShape, key: string): number | undefined {
  return numericValueOrUndefined(record[key]);
}

function firstNumericField(record: PiUsageShape, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = numericField(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function nestedNumericField(
  record: PiUsageShape,
  paths: readonly (readonly string[])[],
): number | undefined {
  for (const path of paths) {
    let value: unknown = record;
    for (const key of path) value = asRecord(value)?.[key];
    const parsed = numericValueOrUndefined(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function numericValueOrUndefined(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function hasUsage(usage: NormalizedPiUsage): boolean {
  return (
    usage.inputTokens +
      usage.outputTokens +
      usage.reasoningTokens +
      usage.cacheReadTokens +
      usage.cacheWriteTokens !==
    0
  );
}

function readCostUsd(usage: PiUsageShape): number | null {
  const cost = asRecord(usage['cost']);
  return (
    numericValueOrUndefined(cost?.['total']) ??
    numericValueOrUndefined(usage['costUsd']) ??
    numericValueOrUndefined(usage['cost_usd']) ??
    null
  );
}

function readTimestamp(message: unknown): number | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const value = Reflect.get(message, 'timestamp') ?? Reflect.get(message, 'created_at');
  if (typeof value === 'string') {
    const numeric = Number(value);
    const parsed = Number.isFinite(numeric) ? numeric : Date.parse(value);
    if (!Number.isFinite(parsed)) return undefined;
    return parsed > 0 && parsed < 1_000_000_000_000 ? parsed * 1000 : parsed;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
  }
  return undefined;
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}
