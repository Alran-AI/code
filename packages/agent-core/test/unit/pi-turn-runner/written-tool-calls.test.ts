import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type Tool } from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { readWrittenToolCalls, withWrittenToolCalls } from '../../../src/pi-turn-runner/written-tool-calls.js';

const tools = [
  { name: 'read', description: '', parameters: Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) }) },
  { name: 'edit', description: '', parameters: Type.Object({ old_string: Type.String(), replace_all: Type.Boolean() }) },
] as unknown as Tool[];

const answer = (text: string, more: Partial<AssistantMessage> = {}): AssistantMessage =>
  ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 0, ...more }) as AssistantMessage;
const calls = (message: AssistantMessage) =>
  readWrittenToolCalls(message, tools).content.flatMap((block) =>
    block.type === 'toolCall' ? [[block.name, block.arguments]] : [],
  );

describe('tool calls written as text', () => {
  it.each([
    ['Hermes', '<tool_call>\n{"name": "read", "arguments": {"path": "a.js", "limit": 5}}\n</tool_call>'],
    ['Hermes without an end', '<tool_call>\n{"name": "read", "arguments": {"path": "a.js", "limit": 5}}'],
    ['arguments as text', '<tool_call>{"name": "read", "arguments": "{\\"path\\": \\"a.js\\", \\"limit\\": 5}"}</tool_call><|im_end|>'],
    ['Qwen Coder', '<tool_call>\n<function=read>\n<parameter=path>\na.js\n</parameter>\n<parameter=limit>\n5\n</parameter>\n</function>\n</tool_call>'],
    ['Qwen Coder without a wrapper', '<function=read>\n<parameter=path>\na.js\n</parameter>\n<parameter=limit>5</parameter>\n</function>'],
    ['the invoke notation', '<vendor:tool_call>\n<invoke name="read">\n<parameter name="path">a.js</parameter>\n<parameter name="limit">5</parameter>\n</invoke>\n</vendor:tool_call>'],
  ])('are taken from %s', (_name, text) => {
    expect(calls(answer(text))).toEqual([['read', { path: 'a.js', limit: 5 }]]);
  });

  it('keep the text before them, and their order', () => {
    const one = '<tool_call>\n{"name": "read", "arguments": {"path": "1"}}\n</tool_call>';
    const message = readWrittenToolCalls(answer(`I look at both files.\n\n${one}\n${one.replace('"1"', '"2"')}\n`), tools);
    expect(message.stopReason).toBe('toolUse');
    expect(message.content).toMatchObject([
      { type: 'text', text: 'I look at both files.' },
      { type: 'toolCall', name: 'read', arguments: { path: '1' } },
      { type: 'toolCall', name: 'read', arguments: { path: '2' } },
    ]);
    const ids = message.content.flatMap((block) => (block.type === 'toolCall' ? [block.id] : []));
    expect(new Set(ids).size).toBe(2);
  });

  it('keep the text of an edit as it was written', () => {
    const text = '<function=edit>\n<parameter=old_string>\n  "5"\n\n  if (a < b) {}\n</parameter>\n<parameter=replace_all>True</parameter>\n</function>';
    expect(calls(answer(text))).toEqual([['edit', { old_string: '  "5"\n\n  if (a < b) {}', replace_all: true }]]);
  });

  it('are found at the end of the reasoning when there is no answer', () => {
    const thinking = 'I need the file.\n<tool_call>\n{"name": "read", "arguments": {"path": "a.js"}}\n</tool_call>';
    const content = [{ type: 'thinking', thinking, thinkingSignature: 's' }, { type: 'text', text: '\n' }];
    const message = readWrittenToolCalls(answer('', { content } as Partial<AssistantMessage>), tools);
    expect(message.content).toMatchObject([{ type: 'thinking', thinking }, { type: 'toolCall', name: 'read' }]);
  });

  const call = '<tool_call>{"name": "read", "arguments": {"path": "a.js"}}</tool_call>';
  it.each([
    ['an example in a code block', answer(`The notation is:\n\`\`\`\n${call}\n\`\`\``)],
    ['an example in an open code block', answer(`The notation is:\n\`\`\`\n${call}`)],
    ['text that goes on', answer(`${call}\nis how it is written.`)],
    ['an unknown tool', answer(call.replace('read', 'launch'))],
    ['a call that was cut off', answer(call.slice(0, 40))],
    ['a response that hit the limit', answer(call, { stopReason: 'length' })],
    ['a response with a real call', answer('', { content: [{ type: 'text', text: call }, { type: 'toolCall', id: '1', name: 'read', arguments: {} }] } as Partial<AssistantMessage>)],
    ['an ordinary answer', answer('Done. All tests pass.')],
  ])('are not seen in %s', (_name, message) => {
    expect(readWrittenToolCalls(message, tools)).toBe(message);
  });

  it('reach whoever reads the stream or its result', async () => {
    const base = (() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: answer('') });
      stream.push({ type: 'done', reason: 'stop', message: answer(call) });
      return stream;
    }) as unknown as StreamFn;
    const run = async (context: object) => {
      const stream = await withWrittenToolCalls(base)({} as never, context as never, undefined as never);
      const types: string[] = [];
      for await (const event of stream) types.push(event.type === 'done' ? `done ${event.reason}` : event.type);
      return [types, (await stream.result()).stopReason];
    };
    expect(await run({ messages: [], tools })).toEqual([['start', 'done toolUse'], 'toolUse']);
    expect(await run({ messages: [] })).toEqual([['start', 'done stop'], 'stop']);
  });
});
