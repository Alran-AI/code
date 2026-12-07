import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { RuntimeTool } from '@alran/agent-core/tools';
import {
  buildOrReuseIndex,
  type McpDisclosureOptions,
  type McpDisclosurePlan,
  type McpModelIdentity,
  type McpToolEntry,
} from '@alran/agent-tools';

interface FrozenInlineEntry {
  readonly toolName: string;
  readonly signature: string;
  readonly definition: RuntimeTool['def'];
  readonly tool: RuntimeTool;
}

interface SessionWindow {
  readonly fingerprint: string;
  readonly compactionKey: string;
  readonly deferred: boolean;
  readonly thresholdTokens: number;
  readonly inlineConfigured: readonly FrozenInlineEntry[];
}

export interface McpDisclosureWindowResult {
  readonly plan: McpDisclosurePlan;
  /** True when configured MCP declarations were held back to preserve this Session's prefix. */
  readonly changesHeld: boolean;
}

const MAX_SESSIONS = 512;
const sessions = new Map<string, SessionWindow>();

/**
 * Keeps configured MCP declarations stable for the lifetime of a Session's
 * current history generation. Runtime implementations are refreshed every
 * Turn; changed or removed declarations become unavailable stubs rather than
 * executing an implementation against a stale schema. New declarations are
 * admitted after compaction. When Tool Search was enabled at window start, its
 * static gateways stay visible and its searchable registry is refreshed from
 * the live inventory each Turn.
 */
export function applyMcpDisclosureWindow(input: {
  readonly sessionId: string;
  readonly entries: readonly McpToolEntry[];
  readonly plan: McpDisclosurePlan;
  readonly options: McpDisclosureOptions;
  readonly model: McpModelIdentity;
  readonly history?: readonly AgentMessage[];
  readonly ptc: boolean;
}): McpDisclosureWindowResult {
  const fingerprint = JSON.stringify({
    provider: input.model.provider,
    id: input.model.id,
    options: input.options,
    ptc: input.ptc,
  });
  const compactionKey = lastCompactionKey(input.history);
  let window = getSession(input.sessionId);
  if (
    !window ||
    window.fingerprint !== fingerprint ||
    window.compactionKey !== compactionKey
  ) {
    window = startWindow(input, fingerprint, compactionKey);
    remember(input.sessionId, window);
    return { plan: input.plan, changesHeld: false };
  }

  const liveByName = new Map<string, McpToolEntry>(
    input.entries.map((entry) => [entry.tool.def.name, entry] as const),
  );
  if (window.deferred) {
    // Tool Search and mcp_invoke remain declared even when the live pool shrinks
    // below the automatic-defer threshold. The pool behind those gateways is
    // refreshed, so newly connected tools are discoverable without a prefix miss.
    const deferredEntries = input.entries.filter(
      (entry) => entry.source === 'configured',
    );
    const index = buildOrReuseIndex(deferredEntries, {
      maxSchemaTextLen: input.options.maxSchemaTextLen,
    });
    const inlineTools = input.plan.inlineTools.filter((tool) => {
      const entry = liveByName.get(tool.def.name);
      return entry?.source !== 'configured';
    });
    const estTokens = deferredEntries.reduce(
      (total, entry) =>
        total +
        (input.options.estimateTokens?.(entry.tool.def) ??
          Math.ceil(
            JSON.stringify({
              name: entry.tool.def.name,
              description: entry.tool.def.description,
              schema: entry.tool.def.schema,
            }).length / 4,
          )),
      0,
    );
    return {
      plan: {
        deferred: true,
        inlineTools,
        deferredRegistry: new Map<string, RuntimeTool>(
          deferredEntries.map(({ tool }) => [tool.def.name, tool] as const),
        ),
        index,
        stats: {
          candidateCount: deferredEntries.length,
          indexedCount: index.size,
          estTokens,
          thresholdTokens: window.thresholdTokens,
        },
      },
      changesHeld: false,
    };
  }

  const changesHeld = configuredEntriesChanged(
    window.inlineConfigured,
    input.entries,
  );
  const frozenTools = window.inlineConfigured.map((frozen) => {
    const current = liveByName.get(frozen.toolName);
    if (current && signatureOf(current) === frozen.signature) {
      // Preserve the frozen LLM-facing contract but capture this Turn's live implementation.
      return { ...current.tool, def: frozen.definition };
    }
    return unavailableTool(
      frozen,
      current ? 'Its definition changed' : 'The server is no longer available',
    );
  });
  const inlineTools = [
    ...input.plan.inlineTools.filter(
      (tool) => liveByName.get(tool.def.name)?.source !== 'configured',
    ),
    ...frozenTools,
  ];
  return {
    plan: { deferred: false, inlineTools },
    changesHeld,
  };
}

export function forgetMcpDisclosureWindow(sessionId: string): void {
  sessions.delete(sessionId);
}

export function forgetAllMcpDisclosureWindowsForTest(): void {
  sessions.clear();
}

function startWindow(
  input: Parameters<typeof applyMcpDisclosureWindow>[0],
  fingerprint: string,
  compactionKey: string,
): SessionWindow {
  const inlineNames = new Set(
    input.plan.inlineTools.map((tool) => tool.def.name),
  );
  const inlineConfigured = input.entries
    .filter(
      (entry) =>
        entry.source === 'configured' && inlineNames.has(entry.tool.def.name),
    )
    .map((entry) => ({
      toolName: entry.tool.def.name,
      signature: signatureOf(entry),
      definition: entry.tool.def,
      tool: entry.tool,
    }));
  return {
    fingerprint,
    compactionKey,
    deferred: input.plan.deferred,
    thresholdTokens: input.plan.deferred ? input.plan.stats.thresholdTokens : 0,
    inlineConfigured,
  };
}

function signatureOf(entry: McpToolEntry): string {
  return JSON.stringify([
    entry.source,
    entry.serverName ?? null,
    Reflect.get(entry.tool.def, 'loading') ?? null,
    entry.tool.def.description,
    entry.tool.def.schema,
  ]);
}

function configuredEntriesChanged(
  frozen: readonly FrozenInlineEntry[],
  current: readonly McpToolEntry[],
): boolean {
  const live = new Map(
    current
      .filter((entry) => entry.source === 'configured')
      .map((entry) => [entry.tool.def.name, entry] as const),
  );
  return (
    frozen.some((entry) => {
      const currentEntry = live.get(entry.toolName);
      return !currentEntry || signatureOf(currentEntry) !== entry.signature;
    }) ||
    [...live.keys()].some(
      (name) => !frozen.some((entry) => entry.toolName === name),
    )
  );
}

function unavailableTool(
  frozen: FrozenInlineEntry,
  reason: string,
): RuntimeTool {
  return {
    ...frozen.tool,
    def: frozen.definition,
    impl: {
      execute: async () => {
        throw new Error(
          `MCP tool "${frozen.toolName}" is unavailable in this Session because ${reason.toLowerCase()}. ` +
            'Run context compaction before retrying so the tool catalog can be refreshed.',
        );
      },
    },
  } as RuntimeTool;
}

function lastCompactionKey(
  history: readonly AgentMessage[] | undefined,
): string {
  if (!history) return '';
  let key = '';
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index] as AgentMessage & Record<string, unknown>;
    if (message.role === 'compactionSummary') {
      key = JSON.stringify([
        index,
        message.role,
        Reflect.get(message, 'summary') ?? '',
        Reflect.get(message, 'timestamp') ?? null,
        Reflect.get(message, 'tokensBefore') ?? null,
      ]);
    } else if (Reflect.get(message, 'archonCompaction') !== undefined) {
      key = JSON.stringify([
        index,
        Reflect.get(message, 'archonCompaction'),
        Reflect.get(message, 'timestamp') ?? null,
      ]);
    }
  }
  return key;
}

function getSession(sessionId: string): SessionWindow | undefined {
  const value = sessions.get(sessionId);
  if (value) {
    sessions.delete(sessionId);
    sessions.set(sessionId, value);
  }
  return value;
}

function remember(sessionId: string, value: SessionWindow): void {
  sessions.delete(sessionId);
  sessions.set(sessionId, value);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}
