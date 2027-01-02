import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { EngineTool } from './tool-batch.js';

/**
 * Which tools the model gets to see.
 *
 * Every definition is paid for with every request, and a long list makes the choice harder. So a
 * tool that needs an occasion (`offerWhen`) stays out until the conversation shows one. From then
 * on it stays for the rest of the turn, at the end of the list, so that the start of the request
 * keeps its cache. A tool that is not offered can still be run when the model asks for it.
 */
export type OnDemandTool = EngineTool & {
  readonly offerWhen?: (message: AgentMessage) => boolean;
};

export class ToolOffer {
  private readonly always: OnDemandTool[];
  private readonly waiting: Set<OnDemandTool>;
  private readonly seen = new WeakSet<object>();
  private offered: OnDemandTool[];

  constructor(tools: readonly OnDemandTool[]) {
    this.always = tools.filter((tool) => !tool.offerWhen);
    this.waiting = new Set(tools.filter((tool) => tool.offerWhen));
    this.offered = this.always;
  }

  /** The tools for a request with these messages. The same array as long as nothing changes. */
  for(messages: readonly AgentMessage[]): OnDemandTool[] {
    if (this.waiting.size === 0) return this.offered;
    for (const message of messages) {
      if (this.seen.has(message)) continue;
      this.seen.add(message);
      const due = [...this.waiting].filter((tool) => isDue(tool, message));
      if (due.length === 0) continue;
      for (const tool of due) this.waiting.delete(tool);
      this.offered = [...this.offered, ...due];
    }
    return this.offered;
  }
}

const definitions = new WeakMap<OnDemandTool, AgentTool>();

/**
 * What the provider gets of a tool: without what only the engine needs, and with the choices of a
 * parameter written as one list. The same object for the same tool.
 */
export function withoutEngineFields(tool: OnDemandTool): AgentTool {
  let definition = definitions.get(tool);
  if (!definition) {
    const { offerWhen: _offerWhen, readsOnly: _readsOnly, ...rest } = tool;
    definition = { ...rest, parameters: withChoicesListed(rest.parameters) as typeof rest.parameters };
    definitions.set(tool, definition);
  }
  return definition;
}

/**
 * `anyOf: [{const: "a", type: "string"}, {const: "b", type: "string"}]` says the same as
 * `type: "string", enum: ["a", "b"]`, in twice the text, and in a form that small models and some
 * servers handle worse. Returns the very same value when there is nothing to rewrite.
 */
export function withChoicesListed(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    const items = schema.map(withChoicesListed);
    return items.some((item, index) => item !== schema[index]) ? items : schema;
  }
  if (typeof schema !== 'object' || schema === null) return schema;
  const entries = Object.entries(schema);
  const rewritten = entries.map(([key, value]) => [key, withChoicesListed(value)] as const);
  const changed = rewritten.some(([, value], index) => value !== entries[index]![1]);
  const node = changed ? Object.fromEntries(rewritten) : (schema as Record<string, unknown>);
  const { anyOf, ...rest } = node as { anyOf?: unknown };
  if (!Array.isArray(anyOf) || anyOf.length === 0 || !anyOf.every(isStringChoice)) return node;
  if ('enum' in rest) return node;
  return { ...rest, type: 'string', enum: anyOf.map((choice) => choice.const) };
}

function isStringChoice(value: unknown): value is { const: string } {
  if (typeof value !== 'object' || value === null) return false;
  const { const: constant, type, ...others } = value as Record<string, unknown>;
  return typeof constant === 'string' && type === 'string' && Object.keys(others).length === 0;
}

function isDue(tool: OnDemandTool, message: AgentMessage): boolean {
  try {
    return tool.offerWhen?.(message) === true;
  } catch {
    // Better one definition too many than a tool that never shows up.
    return true;
  }
}
