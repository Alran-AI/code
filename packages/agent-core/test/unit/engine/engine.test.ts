import type { AgentEvent, AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { AgentEngine, type AgentEngineOptions, type OnDemandTool } from '../../../src/engine/index.js';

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

const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: 0 });

type Call = readonly [name: string, args?: Record<string, unknown>];

function answer(text: string, calls: readonly Call[] = []): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...calls.map(([name, args], index) => ({
        type: 'toolCall' as const,
        id: `${name}-${index}`,
        name,
        arguments: args ?? {},
      })),
    ],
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
    stopReason: calls.length > 0 ? 'toolUse' : 'stop',
    timestamp: 0,
  };
}

function setup(
  answers: readonly (AssistantMessage | Error)[],
  tools: OnDemandTool[] = [],
  options: Partial<AgentEngineOptions> = {},
) {
  const requests: Context[] = [];
  const events: AgentEvent[] = [];
  const streamFn = ((_model: unknown, context: Context) => {
    requests.push({ ...context, messages: [...context.messages] });
    const next = answers[requests.length - 1];
    if (next instanceof Error) throw next;
    if (!next) throw new Error('unexpected request');
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: next };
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
    ...options,
  });
  engine.subscribe((event) => {
    events.push(event);
  });
  return { engine, requests, events };
}

/** A tool that records when it starts and ends, and takes a moment in between. */
function recorder() {
  const log: string[] = [];
  const tool = (name: string, extra: Partial<OnDemandTool> = {}): OnDemandTool => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}, { additionalProperties: true }) as never,
    async execute(id) {
      log.push(`+${id}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      log.push(`-${id}`);
      return { content: [{ type: 'text', text: id }], details: {} };
    },
    ...extra,
  });
  return { log, tool };
}

const roles = (engine: AgentEngine) => engine.state.messages.map(({ role }) => role);

describe('AgentEngine', () => {
  it('repeats steps until the model answers without a tool call', async () => {
    const { tool } = recorder();
    const { engine, requests, events } = setup([answer('', [['a']]), answer('done')], [tool('a')]);
    await engine.prompt([user('go')]);
    expect(roles(engine)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(requests.map(({ messages }) => messages.length)).toEqual([1, 3]);
    expect(events.map(({ type }) => type)).toEqual([
      'agent_start',
      'turn_start',
      'message_start',
      'message_end',
      'message_start',
      'message_end',
      'tool_execution_start',
      'tool_execution_end',
      'message_start',
      'message_end',
      'turn_end',
      'turn_start',
      'message_start',
      'message_end',
      'turn_end',
      'agent_end',
    ]);
  });

  it('only ever appends to what the previous request contained', async () => {
    const { tool } = recorder();
    const { engine, requests } = setup(
      [answer('', [['a']]), answer('', [['a'], ['a']]), answer('done')],
      [tool('a')],
    );
    await engine.prompt([user('go')]);
    for (const [index, request] of requests.slice(1).entries()) {
      const previous = requests[index]?.messages ?? [];
      expect(request.messages.slice(0, previous.length)).toEqual(previous);
      expect(request.tools).toEqual(requests[index]?.tools);
    }
  });

  it('does not send the same long text twice, unless compaction took the first one', async () => {
    const { tool } = recorder();
    const text = 'line of a file\n'.repeat(200);
    const read = tool('read', {
      executionMode: 'parallel',
      execute: async () => ({ content: [{ type: 'text', text }], details: {} }),
    });
    const steps = [answer('', [['read']]), answer('', [['read']]), answer('', [['read']]), answer('done')];
    const { engine } = setup(steps, [read]);
    const shown = () =>
      engine.state.messages.flatMap((message) =>
        message.role === 'toolResult' ? [message.content.some((block) => block.type === 'text' && block.text === text)] : [],
      );
    await engine.prompt([user('go')]);
    expect(shown()).toEqual([true, false, true]);

    const compacted = setup([answer('', [['read']]), answer('', [['read']]), answer('done')], [read]);
    compacted.engine.prepareRequest = async () => {
      if (compacted.requests.length === 1) compacted.engine.state.messages = [user('summary')];
      return compacted.engine.state.messages;
    };
    await compacted.engine.prompt([user('go')]);
    const [result] = compacted.engine.state.messages.filter(({ role }) => role === 'toolResult');
    expect(result).toMatchObject({ content: [{ text }] });
  });

  it('reads side by side, and runs everything else alone and in order', async () => {
    const { log, tool } = recorder();
    const read = tool('read', { executionMode: 'parallel' });
    const bash = { ...tool('bash'), readsOnly: (args: unknown) => (args as { ro?: boolean }).ro === true };
    const { engine } = setup(
      [answer('', [['read'], ['bash', { ro: true }], ['bash'], ['read'], ['read']]), answer('done')],
      [read, bash],
    );
    await engine.prompt([user('go')]);
    expect(log.slice(0, 2)).toEqual(['+read-0', '+bash-1']);
    expect(log.slice(4, 6)).toEqual(['+bash-2', '-bash-2']);
    expect(log.slice(6, 8)).toEqual(['+read-3', '+read-4']);
    const results = engine.state.messages.filter(({ role }) => role === 'toolResult');
    expect(results.map((message) => (message as { toolCallId: string }).toolCallId)).toEqual([
      'read-0',
      'bash-1',
      'bash-2',
      'read-3',
      'read-4',
    ]);
  });

  it('answers every call when a hook stops the agent', async () => {
    const { log, tool } = recorder();
    const { engine, requests } = setup([answer('', [['a'], ['a'], ['a']])], [tool('a')]);
    engine.beforeToolCall = async ({ toolCall }) =>
      toolCall.id === 'a-1' ? { block: true, reason: 'no', terminateAgent: true } : undefined;
    await engine.prompt([user('go')]);
    expect(log).toEqual(['+a-0', '-a-0']);
    expect(requests).toHaveLength(1);
    expect(roles(engine).filter((role) => role === 'toolResult')).toHaveLength(3);
  });

  it('gives steering messages to the next step and follow-ups to the end', async () => {
    const { tool } = recorder();
    const { engine, requests } = setup(
      [answer('', [['a']]), answer('one'), answer('two')],
      [tool('a')],
    );
    engine.followUp(user('later'));
    const unsubscribe = engine.subscribe((event) => {
      if (event.type !== 'tool_execution_end') return;
      engine.steer(user('now'));
      unsubscribe();
    });
    await engine.prompt([user('go')]);
    const last = (index: number) => requests[index]?.messages.at(-1)?.content;
    expect(last(1)).toBe('now');
    expect(last(2)).toBe('later');
  });

  it('offers a tool once there is an occasion, and keeps it', async () => {
    const { tool } = recorder();
    const late = tool('late', {
      offerWhen: (message) => message.role === 'toolResult' && message.toolName === 'start',
    });
    const { engine, requests } = setup(
      [answer('', [['start']]), answer('', [['start']]), answer('done')],
      [late, tool('start')],
    );
    await engine.prompt([user('go')]);
    expect(requests.map(({ tools }) => tools?.map(({ name }) => name))).toEqual([
      ['start'],
      ['start', 'late'],
      ['start', 'late'],
    ]);
  });

  it('keeps its own notes on a tool out of the request', async () => {
    const { tool } = recorder();
    const { engine, requests } = setup(
      [answer('done')],
      [tool('late', { offerWhen: () => true, readsOnly: () => true })],
    );
    await engine.prompt([user('go')]);
    const [sent] = requests[0]?.tools ?? [];
    expect(sent).toMatchObject({ name: 'late', description: 'late' });
    expect(sent).not.toHaveProperty('offerWhen');
    expect(sent).not.toHaveProperty('readsOnly');
  });

  it('runs a tool that was not offered', async () => {
    const { log, tool } = recorder();
    const { engine } = setup(
      [answer('', [['late']]), answer('done')],
      [tool('late', { offerWhen: () => false })],
    );
    await engine.prompt([user('go')]);
    expect(log).toEqual(['+late-0', '-late-0']);
  });

  it('takes an argument under a name that other tools use for it', async () => {
    const seen: unknown[] = [];
    const { tool } = recorder();
    const edit = tool('edit', {
      parameters: Type.Object(
        { file_path: Type.String(), old_string: Type.String(), note: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ) as never,
      async execute(_id, args) {
        seen.push(args);
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
    });
    const { engine } = setup(
      [
        answer('', [
          ['edit', { path: 'a.js', oldText: 'x', note: 'n' }],
          ['edit', { path: 'a.js', file: 'b.js', old_string: 'x' }],
          ['edit', { file_path: 'a.js', path: 'b.js', old_string: 'x' }],
        ]),
        answer('done'),
      ],
      [edit],
    );
    await engine.prompt([user('go')]);
    expect(seen).toEqual([{ file_path: 'a.js', old_string: 'x', note: 'n' }]);
    // Two values for one parameter: the model has to say which one it means.
    const results = engine.state.messages.filter(({ role }) => role === 'toolResult');
    expect(results.map((result) => Reflect.get(result, 'isError'))).toEqual([false, true, true]);
  });

  it('ends a broken request with an error message, and can go on afterwards', async () => {
    const { engine } = setup([new Error('offline'), answer('back')]);
    await engine.prompt([user('go')]);
    expect(engine.state.errorMessage).toBe('offline');
    expect(roles(engine)).toEqual(['user', 'assistant']);
    engine.state.messages = engine.state.messages.slice(0, -1);
    await engine.continue();
    expect(engine.state.errorMessage).toBeUndefined();
    expect(roles(engine)).toEqual(['user', 'assistant']);
  });

  it('waits for running tools before it reports a failed delivery', async () => {
    const { log, tool } = recorder();
    const { engine } = setup(
      [answer('', [['read'], ['read']])],
      [tool('read', { executionMode: 'parallel' })],
    );
    engine.subscribe((event) => {
      if (event.type === 'tool_execution_end') throw new Error('disk full');
    });
    await engine.prompt([user('go')]);
    expect(engine.state.errorMessage).toBe('disk full');
    expect(log.filter((entry) => entry.startsWith('-'))).toHaveLength(2);
  });

  it('skips what has not started when the run is aborted', async () => {
    const { log, tool } = recorder();
    const { engine } = setup([answer('', [['a'], ['a']]), answer('done')], [tool('a')]);
    engine.subscribe((event) => {
      if (event.type === 'tool_execution_end') engine.abort();
    });
    await engine.prompt([user('go')]);
    expect(log).toEqual(['+a-0', '-a-0']);
    expect(roles(engine).filter((role) => role === 'toolResult')).toHaveLength(2);
  });
});
