import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Context, Tool } from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { isIncompleteJson, toolMeantBy } from '../../../src/engine/argument-help.js';
import { AgentEngine, type AgentEngineOptions, type OnDemandTool } from '../../../src/engine/index.js';
import { withChoicesListed, withoutEngineFields } from '../../../src/engine/tool-offer.js';
import { readWrittenToolCalls } from '../../../src/pi-turn-runner/written-tool-calls.js';

const names = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'web_fetch', 'todowrite'];

describe('toolMeantBy', () => {
  it.each([
    ['Read', 'read'],
    ['WebFetch', 'web_fetch'],
    ['TodoWrite', 'todowrite'],
    ['functions.bash', 'bash'],
    ['read_file', 'read'],
    ['list_dir', 'read'],
    ['str_replace', 'edit'],
    ['run_terminal_cmd', 'bash'],
  ])('takes %s for %s', (asked, meant) => {
    expect(toolMeantBy(asked, names)).toBe(meant);
  });

  it('does not guess', () => {
    // Its commands do several things, so it is not any one of these tools.
    expect(toolMeantBy('str_replace_editor', names)).toBeUndefined();
    expect(toolMeantBy('search', names)).toBeUndefined();
    expect(toolMeantBy('shell', ['read'])).toBeUndefined();
    expect(toolMeantBy('Read', ['READ', 'read_'])).toBeUndefined();
    expect(toolMeantBy('', names)).toBeUndefined();
    expect(toolMeantBy('anything', ['constructor', 'toString'])).toBeUndefined();
  });
});

describe('isIncompleteJson', () => {
  it.each([
    '{"command": "rm -rf /home/me/proj',
    '{"path": "a.js", "content": "const a = 1;\\nconst b = ',
    '{"path": "a.js"',
    '{"todos": [{"content": "a"}',
    // The quote ends the command after `echo `, and the rest would be dropped.
    '{"command": "echo "hello" > a.txt"}',
  ])('refuses %s', (text) => {
    expect(isIncompleteJson(text)).toBe(true);
  });

  it.each([
    '{"command": "echo \\"hello\\""}',
    '{"path": "a.js", "content": "one\ntwo"}',
    '{"a": [1, 2,], }',
    '{}',
    '{"a": ""}  ',
    '{"a": 1}{"a": 1}',
    '',
    '[object Object]',
  ])('lets %s pass', (text) => {
    expect(isIncompleteJson(text)).toBe(false);
  });
});

const model = {
  id: 'm',
  name: 'm',
  api: 'openai-completions',
  provider: 'p',
  baseUrl: '',
  reasoning: false,
  input: [],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as AgentEngineOptions['model'];

interface Written {
  readonly name: string;
  /** The argument text as it arrived. */
  readonly text: string;
  /** What the stream parser made of it. */
  readonly args: Record<string, unknown>;
}

/** Runs one response with these calls, and returns what ran and what came back. */
async function run(calls: readonly Written[]) {
  const ran: { name: string; args: unknown }[] = [];
  const tool = (name: string, parameters: unknown): OnDemandTool => ({
    name,
    label: name,
    description: name,
    parameters: parameters as never,
    async execute(_id, args) {
      ran.push({ name, args });
      return { content: [{ type: 'text', text: 'ok' }], details: {} };
    },
  });
  const tools = [
    tool(
      'read',
      Type.Object({
        path: Type.String(),
        offset: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
    ),
    tool(
      'todowrite',
      Type.Object({
        todos: Type.Array(Type.Object({ content: Type.String() })),
        merge: Type.Optional(Type.Boolean()),
      }),
    ),
  ];
  const message: AssistantMessage = {
    role: 'assistant',
    content: calls.map(({ name, args }, index) => ({
      type: 'toolCall' as const,
      id: `c${index}`,
      name,
      arguments: args,
    })),
    api: model.api,
    provider: 'p',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 0,
  };
  let requests = 0;
  const streamFn = ((_model: unknown, _context: Context) => {
    requests += 1;
    const next = requests === 1 ? message : { ...message, content: [], stopReason: 'stop' as const };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: next };
        if (next === message) {
          for (const [contentIndex, { text }] of calls.entries()) {
            const half = Math.floor(text.length / 2);
            yield { type: 'toolcall_start', contentIndex, partial: next };
            yield { type: 'toolcall_delta', contentIndex, delta: text.slice(0, half), partial: next };
            yield { type: 'toolcall_delta', contentIndex, delta: text.slice(half), partial: next };
          }
        }
        yield { type: 'done', reason: 'stop', message: next };
      },
      result: async () => next,
    };
  }) as unknown as StreamFn;
  const engine = new AgentEngine({
    systemPrompt: 's',
    model,
    thinkingLevel: 'off',
    tools,
    messages: [],
    streamFn,
    convertToLlm: (messages) => messages as Context['messages'],
  });
  await engine.prompt([{ role: 'user', content: 'go', timestamp: 0 } as AgentMessage]);
  const results = engine.state.messages.flatMap((entry) =>
    entry.role === 'toolResult'
      ? [{ name: entry.toolName, isError: entry.isError, text: JSON.stringify(entry.content) }]
      : [],
  );
  const asked = engine.state.messages.flatMap((entry) =>
    entry.role === 'assistant'
      ? entry.content.flatMap((block) => (block.type === 'toolCall' ? [block.name] : []))
      : [],
  );
  return { ran, results, asked };
}

const call = (name: string, args: Record<string, unknown>): Written => ({
  name,
  args,
  text: JSON.stringify(args),
});

describe('a call that would cost a second attempt', () => {
  it('runs under the real name of the tool, which history and results then carry', async () => {
    const { ran, results, asked } = await run([call('Read', { file_path: 'a' })]);
    expect(ran).toEqual([{ name: 'read', args: { path: 'a' } }]);
    expect(results).toMatchObject([{ name: 'read', isError: false }]);
    expect(asked).toEqual(['read']);
  });

  it('runs with numbers, switches and lists that arrived as text', async () => {
    const { ran } = await run([
      call('read', { path: 'a', offset: '20', limit: null }),
      call('todowrite', { todos: '[{"content":"x"}]', merge: 'false' }),
    ]);
    expect(ran).toEqual([
      { name: 'read', args: { path: 'a', offset: 20 } },
      { name: 'todowrite', args: { todos: [{ content: 'x' }], merge: false } },
    ]);
  });

  it('stays refused when the value cannot be meant', async () => {
    const { ran, results } = await run([call('read', { path: 'a', offset: 'the start' })]);
    expect(ran).toEqual([]);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.text).toContain('read takes: { path: string');
  });
});

describe('a call whose arguments break off', () => {
  it('does not run, however much the parser could make of it', async () => {
    const { ran, results } = await run([
      { name: 'read', text: '{"path": "/home/me/pro', args: { path: '/home/me/pro' } },
      call('read', { path: 'b' }),
    ]);
    expect(ran).toEqual([{ name: 'read', args: { path: 'b' } }]);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.text).toContain('Nothing was run');
  });
});

describe('a written call under another name', () => {
  it('is taken and typed like one with the real name', () => {
    const tools = [
      { name: 'read', description: '', parameters: Type.Object({ offset: Type.Number() }) },
    ] as unknown as Tool[];
    const message = {
      stopReason: 'stop',
      content: [
        {
          type: 'text',
          text: '<tool_call>\n<function=read_file>\n<parameter=offset>\n3\n</parameter>\n</function>\n</tool_call>',
        },
      ],
    } as unknown as AssistantMessage;
    expect(readWrittenToolCalls(message, tools).content).toMatchObject([
      { type: 'toolCall', name: 'read', arguments: { offset: 3 } },
    ]);
  });
});

describe('what the provider gets of a tool', () => {
  it('lists the choices of a parameter once, and keeps everything else', () => {
    const tool = {
      name: 'grep',
      label: 'grep',
      description: 'd',
      readsOnly: () => true,
      parameters: Type.Object({
        mode: Type.Optional(
          Type.Union([Type.Literal('content'), Type.Literal('count')], { description: 'What.' }),
        ),
        value: Type.Union([Type.String(), Type.Number()]),
        list: Type.Array(Type.Union([Type.Literal('a'), Type.Literal('b')])),
      }),
    } as unknown as OnDemandTool;
    const sent = withoutEngineFields(tool);
    expect(JSON.parse(JSON.stringify(sent.parameters))).toEqual({
      type: 'object',
      required: ['value', 'list'],
      properties: {
        mode: { description: 'What.', type: 'string', enum: ['content', 'count'] },
        value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        list: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
      },
    });
    expect(sent).not.toHaveProperty('readsOnly');
    expect(withoutEngineFields(tool)).toBe(sent);
  });

  it('leaves a parameter that already has a list alone', () => {
    const schema = { enum: ['a'], anyOf: [{ type: 'string', const: 'a' }, { type: 'string', const: 'b' }] };
    expect(withChoicesListed(schema)).toBe(schema);
  });

  it('sends a schema without such choices as it is', () => {
    const parameters = Type.Object({ path: Type.String() });
    expect(withChoicesListed(parameters)).toBe(parameters);
  });
});
