import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { FinishedToolCall } from './tool-call.js';

/**
 * Does not put the same long text into the conversation twice.
 *
 * Models like to read a file again that they read a few steps ago. When the result is exactly the
 * same, and the first one is still in front of the model, a sentence that points there is enough:
 * otherwise every following request carries the text twice.
 *
 * What was read far back is given in full again, because smaller models no longer find it there.
 * And whoever asks a second time gets it in full too, so nobody is left without the text.
 */
export class RepeatedResults {
  /** Texts that were replaced by a pointer the last time. */
  private readonly pointedTo = new Set<string>();

  review(finished: FinishedToolCall, messages: readonly AgentMessage[]): FinishedToolCall {
    const { result, isError, toolCall } = finished;
    const [block, ...others] = result.content;
    if (isError || others.length > 0 || block?.type !== 'text') return finished;
    const { text } = block;
    if (text.length < MIN_CHARS || !isInSight(messages, toolCall.name, text)) return finished;
    if (this.pointedTo.delete(text)) return finished;
    this.pointedTo.add(text);
    const lines = text.trimEnd().split('\n').length;
    const pointer =
      `Unchanged: this gives exactly the same ${lines} lines as your earlier ${toolCall.name} call above, ` +
      'so they are not repeated here. Use the earlier result.';
    return { ...finished, result: { ...result, content: [{ type: 'text', text: pointer }] } };
  }
}

/** Below this the sentence saves too little. */
const MIN_CHARS = 1200;
/** How far back a result may be, in characters of tool results after it. */
const IN_SIGHT_CHARS = 60_000;

function isInSight(messages: readonly AgentMessage[], toolName: string, text: string): boolean {
  let passed = 0;
  for (let index = messages.length - 1; index >= 0 && passed <= IN_SIGHT_CHARS; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'toolResult') continue;
    const [block, ...others] = message.content;
    if (message.toolName === toolName && !message.isError && others.length === 0) {
      if (block?.type === 'text' && block.text === text) return true;
    }
    for (const part of message.content) if (part.type === 'text') passed += part.text.length;
  }
  return false;
}
