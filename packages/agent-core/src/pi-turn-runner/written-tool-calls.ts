import { randomUUID } from 'node:crypto';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Tool,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { toolMeantBy } from '../engine/argument-help.js';
import { snapshot } from './llm-stream-timeout.js';

/**
 * Turns tool calls that arrive as text into real ones.
 *
 * Open models write a call in a notation of their own, and the server is to translate it. Servers
 * for custom providers often do not, or miss it when the call follows some reasoning. Then the
 * notation ends up in the answer, nothing runs, and the turn is over as if the work was done.
 *
 * Only what can hardly be meant otherwise is taken: the response has no real call, it ends with the
 * notation, outside of a code block, and every call names a tool of this request. The calls then go
 * through the same checks and permissions as all others.
 */
export function withWrittenToolCalls(base: StreamFn): StreamFn {
  return (async (model, context, options) => {
    const stream = await base(model, context, options);
    const { tools } = context;
    if (!tools || tools.length === 0) return stream;
    const out = createAssistantMessageEventStream();
    void (async () => {
      try {
        for await (const event of stream) {
          if (event.type !== 'done') {
            out.push(event);
            continue;
          }
          const message = readWrittenToolCalls(event.message, tools);
          out.push(message === event.message ? event : { type: 'done', reason: 'toolUse', message });
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        out.push({ type: 'error', reason: 'error', error: { ...snapshot(undefined, model), errorMessage } });
      }
      out.end();
    })();
    return out;
  }) as StreamFn;
}

/** Returns the very same message when there is nothing to take. */
export function readWrittenToolCalls(
  message: AssistantMessage,
  tools: readonly Tool[],
): AssistantMessage {
  const { content } = message;
  if (message.stopReason !== 'stop' || content.some(({ type }) => type === 'toolCall')) return message;
  const index = content.findLastIndex((block) => textOf(block).trim() !== '');
  const block = content[index];
  if (!block) return message;
  const text = textOf(block);
  for (const { index: start } of text.matchAll(OPENING)) {
    if (isInCodeBlock(text.slice(0, start))) continue;
    const calls = parseCalls(text.slice(start), tools);
    if (!calls) continue;
    const before = text.slice(0, start).trimEnd();
    // Reasoning stays as it is: it may be signed, and nobody takes it for an answer.
    const kept = block.type === 'thinking' ? [block] : before ? [{ type: 'text' as const, text: before }] : [];
    return {
      ...message,
      content: [...content.slice(0, index), ...kept, ...calls],
      stopReason: 'toolUse',
    };
  }
  return message;
}

function textOf(block: AssistantMessage['content'][number]): string {
  if (block.type === 'text') return block.text;
  return block.type === 'thinking' ? block.thinking : '';
}

function isInCodeBlock(before: string): boolean {
  return (before.match(/^\s*(?:```|~~~)/gmu)?.length ?? 0) % 2 === 1;
}

const OPENING = /<tool_call>|<function=|<(?:\w+:)?(?:tool_call|function_calls)>|<invoke name=/gu;
/** Around one call or several, and what some servers leave at the end. */
const WRAPPING = /^(?:\s|<\/?(?:\w+:)?(?:tool_call|function_calls)>|<\|im_end\|>)+/u;

interface Written {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly length: number;
}

/** All of the text has to be calls, otherwise there is none. */
function parseCalls(text: string, tools: readonly Tool[]): ToolCall[] | undefined {
  const calls: ToolCall[] = [];
  let rest = text.replace(WRAPPING, '');
  while (rest !== '') {
    const call = parseJsonCall(rest) ?? parseTaggedCall(rest, tools);
    const name = call && toolFor(call.name, tools);
    if (!call || name === undefined) return undefined;
    const id = `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    calls.push({ type: 'toolCall', id, name, arguments: call.args as Record<string, any> });
    rest = rest.slice(call.length).replace(WRAPPING, '');
  }
  return calls.length > 0 ? calls : undefined;
}

function toolFor(asked: string, tools: readonly Tool[]): string | undefined {
  const names = tools.map(({ name }) => name);
  return names.includes(asked) ? asked : toolMeantBy(asked, names);
}

/** `{"name": "read", "arguments": {…}}`: Hermes, Qwen up to 3. */
function parseJsonCall(text: string): Written | undefined {
  if (!text.startsWith('{')) return undefined;
  const closing = text.indexOf('</tool_call>');
  const source = closing < 0 ? text : text.slice(0, closing);
  const call = parseJson(source.trim());
  if (!isRecord(call) || typeof call.name !== 'string') return undefined;
  const given = call.arguments ?? call.parameters ?? {};
  const args = typeof given === 'string' ? parseJson(given) : given;
  return isRecord(args) ? { name: call.name, args, length: source.length } : undefined;
}

/** `<function=read><parameter=path>…`: Qwen Coder, Qwen 3.5 and later. `<invoke name="read">…`: several others. */
function parseTaggedCall(text: string, tools: readonly Tool[]): Written | undefined {
  const call =
    /^<function=(?<name>[^>\s]+)>(?<body>[\s\S]*?)<\/function>/u.exec(text) ??
    /^<invoke name="(?<name>[^"]+)">(?<body>[\s\S]*?)<\/invoke>/u.exec(text);
  const { name, body } = call?.groups ?? {};
  if (!call || name === undefined || body === undefined) return undefined;
  const meant = toolFor(name, tools);
  const schema = tools.find((tool) => tool.name === meant)?.parameters as
    | { properties?: Record<string, { type?: unknown }> }
    | undefined;
  const args: Record<string, unknown> = {};
  for (const { groups } of body.matchAll(
    /<parameter(?:=(?<plain>[^>\s]+)| name="(?<quoted>[^"]+)")>\n?(?<value>[\s\S]*?)\n?<\/parameter>/gu,
  )) {
    const key = groups?.plain ?? groups?.quoted ?? '';
    const value = groups?.value ?? '';
    const type = schema?.properties?.[key]?.type;
    // Everything arrives as text; only the schema tells a number from a text of digits.
    args[key] = type === undefined || type === 'string' ? value : (parseJson(value.trim().replace(/^(?:True|False)$/u, (word) => word.toLowerCase())) ?? value);
  }
  return { name, args, length: call[0].length };
}

function parseJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
