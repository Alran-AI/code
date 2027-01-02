/**
 * Where a provider with explicit cache markers may cut the prompt.
 *
 * Two of the four allowed markers go into the conversation: one at its end, so that the next step
 * can read everything up to here, and one where the previous request ended, so that this step
 * finds what the previous one wrote. The provider looks back only a limited number of blocks from
 * a marker; after a wide batch of tool calls the end alone would miss it, and the whole
 * conversation would be paid for again.
 *
 * The others stay where the provider layer puts them: after the tools and after the system
 * prompt. Without any marker in the payload caching is off, or the provider does it by itself, and
 * nothing changes.
 */

const MAX_MARKERS = 4;
const MARKER = 'cache_control';

type Block = Record<string, unknown>;

export function createCacheMarkers(): (payload: unknown) => unknown {
  let previousEnd: string | undefined;

  return (payload) => {
    if (!isBlock(payload) || !Array.isArray(payload.messages)) return payload;
    const messages = payload.messages.filter(isBlock);
    const instructions = messages.filter(isInstruction);
    const conversation = messages.filter((message) => !isInstruction(message));
    const marker = [payload.system, instructions, payload.tools, conversation]
      .flatMap(markedBlocks)
      .at(0)?.[MARKER];
    if (marker === undefined) return payload;

    const end = conversation.length - 1;
    const before = conversation.findIndex((message) => identity(message) === previousEnd);
    for (const block of markedBlocks(conversation)) delete block[MARKER];
    previousEnd = conversation[end] && identity(conversation[end]);

    // Some gateways drop a marker on a tool result. The last message with text of its own then
    // still keeps everything before it cached.
    const speech = conversation[end]?.role === 'tool' ? conversation.findLastIndex(isSpeech) : -1;
    const wanted = [...new Set([end, before, speech])].filter((index) => index >= 0);
    // The earliest marker of the system prompt is the one that a later marker makes redundant.
    const fixed = [payload.system, instructions, payload.tools].flatMap(markedBlocks);
    for (const block of fixed.slice(0, Math.max(0, fixed.length + wanted.length - MAX_MARKERS))) {
      delete block[MARKER];
    }
    for (const index of wanted) mark(conversation, index, marker);
    return payload;
  };
}

/** Marks a message, or the nearest one before it that has something to carry the marker. */
function mark(conversation: readonly Block[], from: number, marker: unknown): void {
  for (let index = from; index >= 0; index -= 1) {
    const message = conversation[index];
    if (!message) continue;
    if (typeof message.content === 'string' && message.content.length > 0) {
      message.content = [{ type: 'text', text: message.content }];
    }
    const block = Array.isArray(message.content)
      ? message.content.filter(isBlock).findLast(canCarryMarker)
      : undefined;
    if (!block) continue;
    block[MARKER] = marker;
    return;
  }
}

function isSpeech({ role, content }: Block): boolean {
  if (role === 'tool') return false;
  if (typeof content === 'string') return content.length > 0;
  return Array.isArray(content) && content.filter(isBlock).some(canCarryMarker);
}

/** Providers refuse a marker on thinking and on empty text. */
function canCarryMarker(block: Block): boolean {
  if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
  return block.type === 'tool_result' || block.type === 'tool_use' || block.type === 'image';
}

function markedBlocks(value: unknown): Block[] {
  if (Array.isArray(value)) return value.flatMap(markedBlocks);
  if (!isBlock(value)) return [];
  return [...(MARKER in value ? [value] : []), ...markedBlocks(value.content)];
}

function isInstruction(message: Block): boolean {
  return message.role === 'system' || message.role === 'developer';
}

/** The same message has the same identity whether or not it carried a marker. */
function identity(message: Block): string {
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content;
  return JSON.stringify({ ...message, content }, (key, value) =>
    key === MARKER ? undefined : (value as unknown),
  );
}

function isBlock(value: unknown): value is Block {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
