/**
 * A local OpenAI-compatible model for tests. It never leaves 127.0.0.1.
 *
 * The last user message steers it, with a plain phrase (see PHRASES) or a marker, so a test decides what the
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

/** Ultra asks for JSON; these are the answers of a very agreeable model. */
function ultraAnswer(everything) {
  if (everything.includes('{"missing": [{"quote"')) return { missing: [], wrong: [] };
  if (everything.includes('{"checks": [{"id": "c1-values"')) {
    return { checks: [{ id: 'c1-exists', criterion: 'C1', command: 'test -f hello.txt', hidden: false }] };
  }
  if (everything.includes('{"problems": [{"id"')) return { problems: [] };
  if (everything.includes('{"checked": [{"criterion"')) {
    const evidence = 'Read hello.txt: it holds the greeting.';
    return { checked: [{ criterion: 'C1', evidence }, { criterion: 'C2', evidence }], findings: [] };
  }
  if (!everything.includes('{"title": "two-or-three-words", "criteria"')) return undefined;
  return {
    title: 'greeting file',
    criteria: [
      { id: 'C1', text: 'A file named hello.txt exists', priority: 'must', proof: 'machine', keeps: false },
      { id: 'C2', text: 'The greeting reads well', priority: 'should', proof: 'review', keeps: false },
    ],
    interfaces: ['hello.txt at the top of the project'],
    forbidden: [],
    tests: [],
    outOfScope: [],
    questions: [],
  };
}

/** Plain sentences that make the model use a tool, so transcripts read naturally. */
const PHRASES = [
  [/run the tests/i, 'bash', { command: "printf '> demo@1.0.0 test\\n\\n  4 passing (21ms)\\n'", description: 'Run the tests' }],
  [/break the build/i, 'bash', { command: 'echo "error TS2322: Type string is not assignable to number" && exit 2', description: 'Build' }],
  [/add release notes/i, 'write', { path: 'NOTES.md', content: '# Release notes\n\n- Faster start\n- Fewer surprises\n' }],
  [/check the service/i, 'bash', { command: 'curl -s http://127.0.0.1:9/health || echo "service is down"', description: 'Check the service' }],
  [/ask me for a colou?r/i, 'ask_user', { title: 'One question', steps: [{ id: 'color', question: 'Which colour should the button be?', options: [{ id: 'violet', label: 'Violet' }, { id: 'green', label: 'Green' }] }] }],
  [/create hello\.txt/i, 'write', { path: 'hello.txt', content: 'Hello!\n' }],
  [/plan the work/i, 'todowrite', { todos: [{ content: 'Read the current code', status: 'completed', priority: 'high' }, { content: 'Change the greeting', status: 'in_progress', priority: 'high' }, { content: 'Run the tests', status: 'pending', priority: 'medium' }] }],
];

function plan(body) {
  const messages = body.messages ?? [];
  const contract = ultraAnswer(messages.map((message) => textOf(message.content)).join('\n'));
  if (contract) return { think: false, slow: false, chunks: [JSON.stringify(contract)] };
  // The message that steers this turn: the last one carrying a marker or a known phrase.
  const steers = (text) => text.includes('[[') || PHRASES.some(([pattern]) => pattern.test(text));
  const userIndex = messages.findLastIndex((m) => m.role === 'user' && steers(textOf(m.content)));
  const marker = userIndex >= 0 ? textOf(messages[userIndex].content) : '';
  const answered = userIndex >= 0 && messages.slice(userIndex + 1).some((m) => m.role === 'tool');
  // Markers of an earlier turn do not act again on a later, plain message.
  const spoken = (text) => text.replaceAll(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const latest = textOf(messages.findLast((m) => m.role === 'user' && spoken(textOf(m.content)))?.content);
  const current = userIndex >= 0 && (latest === marker || answered);

  if (!answered && current) {
    // Only a tool the caller offers: a planner asks about files but has none to write with.
    const offered = new Set((body.tools ?? []).map((tool) => tool.function?.name));
    const phrase = PHRASES.find(([pattern, tool]) => pattern.test(marker) && offered.has(tool));
    if (phrase) return { tool: phrase[1], args: phrase[2] };
    const bash = /\[\[bash:([\s\S]+?)\]\]/.exec(marker);
    if (bash) return { tool: 'bash', args: { command: bash[1], description: 'Run a test command' } };
    const write = /\[\[write:([^\]]+)\]\]/.exec(marker);
    if (write) return { tool: 'write', args: { path: write[1], content: 'line one\nline two\n' } };
    const any = /\[\[tool:(\S+) (\{[\s\S]*?\})\]\]/.exec(marker);
    if (any) return { tool: any[1], args: JSON.parse(any[2]) };
  }
  return {
    think: current && marker.includes('[[think]]'),
    slow: current && marker.includes('[[slow]]'),
    chunks: current && answered ? ['The tool finished. ', ...ANSWER] : ANSWER,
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
