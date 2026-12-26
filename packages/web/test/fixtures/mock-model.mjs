/**
 * A local OpenAI-compatible model for tests. It never leaves 127.0.0.1.
 *
 * The last user message steers it with markers, so a test decides what the
 * "model" does while the real Alran runtime does everything else:
 *   [[bash:<command>]]   call the bash tool
 *   [[write:<path>]]     call the write tool
 *   [[tool:<name> <json>]] call any tool
 *   [[think]]            stream reasoning before the answer
 *   [[slow]]             stream slowly, for stop/steer/reconnect tests
 */
import { createServer } from 'node:http';

const ANSWER = [
  'Here is the **answer** from the mock model.\n\n',
  '```ts\nexport const answer = (): number => 42;\n```\n\n',
  '- first point\n- second point\n',
];

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('\n')
      : '';

function plan(body) {
  const messages = body.messages ?? [];
  let userIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && textOf(messages[i].content).includes('[[')) {
      userIndex = i;
      break;
    }
  }
  const lastUser = userIndex >= 0 ? textOf(messages[userIndex].content) : '';
  const answered = userIndex >= 0 && messages.slice(userIndex + 1).some((m) => m.role === 'tool');
  const latest = textOf([...messages].reverse().find((m) => m.role === 'user')?.content);
  const marker = latest.includes('[[') ? latest : lastUser;

  if (!answered) {
    const bash = /\[\[bash:([\s\S]+?)\]\]/.exec(marker);
    if (bash) return { tool: 'bash', args: { command: bash[1], description: 'Run a test command' } };
    const write = /\[\[write:([^\]]+)\]\]/.exec(marker);
    if (write) return { tool: 'write', args: { path: write[1], content: 'line one\nline two\n' } };
    const any = /\[\[tool:(\S+) (\{[\s\S]*?\})\]\]/.exec(marker);
    if (any) return { tool: any[1], args: JSON.parse(any[2]) };
  }
  return {
    think: marker.includes('[[think]]'),
    slow: marker.includes('[[slow]]'),
    chunks: answered ? ['The tool finished. ', ...ANSWER] : ANSWER,
  };
}

export async function startMockModel({ port = 0, onRequest } = {}) {
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      res.writeHead(400).end();
      return;
    }
    onRequest?.(body);
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
    const base = { id: 'mock', created: 1, model: body.model ?? 'fixture-model' };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Mock title' }, finish_reason: 'stop' }],
          usage,
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish = null, extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
      );
    const step = plan(body);
    const pause = (ms) => new Promise((done) => setTimeout(done, ms));
    if (step.tool) {
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call-${Date.now()}-${++calls}`,
            type: 'function',
            function: { name: step.tool, arguments: JSON.stringify(step.args) },
          },
        ],
      });
      send({}, 'tool_calls', { usage });
    } else {
      if (step.think) {
        for (const part of ['Considering the request. ', 'A short answer is enough.']) {
          send({ role: 'assistant', reasoning_content: part });
          await pause(20);
        }
      }
      const chunks = step.slow
        ? Array.from({ length: 100 }, (_, i) => `word${i + 1} `)
        : step.chunks;
      for (const content of chunks) {
        if (res.destroyed) return;
        send({ role: 'assistant', content });
        await pause(step.slow ? 100 : 15);
      }
      send({}, 'stop', { usage });
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
  };
}
