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

/** When to offer a tool and what it may run next to is for the engine, not for the provider. */
export function withoutEngineFields(tool: OnDemandTool): AgentTool {
  const { offerWhen: _offerWhen, readsOnly: _readsOnly, ...definition } = tool;
  return definition;
}

function isDue(tool: OnDemandTool, message: AgentMessage): boolean {
  try {
    return tool.offerWhen?.(message) === true;
  } catch {
    // Better one definition too many than a tool that never shows up.
    return true;
  }
}
