/**
 * A mock ACP agent for server and browser tests: the protocol as `alran acp`
 * speaks it, with sessions held in memory. MOCK_ACP_ENTRIES adds one session
 * with that many transcript entries, MOCK_ACP_SESSIONS that many older sessions.
 * The list is paged by 50, newest first, as the real one is.
 */
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';

const large = Number(process.env.MOCK_ACP_ENTRIES ?? 0);
const workspace = process.env.MOCK_ACP_CWD ?? process.cwd();
const sessions = new Map();
let counter = 0;

const session = (id, title, extra = {}) =>
  sessions.set(id, { id, title, cwd: workspace, updatedAt: Date.now(), status: 'finished', history: [], ...extra });
session('tui-session', 'Started in the terminal', {
  history: [
    { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'Hello from the TUI' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'An answer in the TUI.' } },
  ],
});
if (large) {
  session('large-session', 'A very long session', {
    history: Array.from({ length: large }, (_, i) => ({
      sessionUpdate: i % 2 ? 'agent_message_chunk' : 'user_message_chunk',
      messageId: `m${i}`,
      content: { type: 'text', text: `Entry number ${i + 1}` },
    })),
  });
}

for (let i = 1; i <= Number(process.env.MOCK_ACP_SESSIONS ?? 0); i += 1) {
  session(`old-${i}`, `Old task ${i}`, { updatedAt: Date.now() - i * 60_000 });
}

const info = (s) => ({
  sessionId: s.id,
  cwd: s.cwd,
  title: s.title,
  updatedAt: new Date(s.updatedAt).toISOString(),
  _meta: { 'alran-code/session': { status: s.status } },
});

const control = () => ({
  modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
  configOptions: [],
});
const get = (id) => {
  const found = sessions.get(id);
  if (!found) throw acp.RequestError.resourceNotFound(id);
  return found;
};

const app = acp.agent({ name: 'mock' });
app.onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }));
app.onRequest(acp.methods.agent.session.list, ({ params }) => {
  const newest = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const from = Number(params.cursor ?? 0);
  return {
    sessions: newest.slice(from, from + 50).map(info),
    ...(from + 50 < newest.length ? { nextCursor: String(from + 50) } : {}),
  };
});
app.onRequest('alran/session/get', (params) => params, ({ params }) => ({ session: info(get(params.sessionId)) }));
app.onRequest(acp.methods.agent.session.new, ({ params }) => {
  const id = `new-${++counter}`;
  session(id, '', { cwd: params.cwd });
  return { sessionId: id, ...control() };
});
app.onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
  for (const update of get(params.sessionId).history) {
    await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update });
  }
  return control();
});
app.onRequest(acp.methods.agent.session.close, () => ({}));
app.onRequest(acp.methods.agent.session.delete, ({ params }) => {
  sessions.delete(params.sessionId);
  return {};
});

const cancelled = new Set();
// Like `alran acp` when a turn is just ending: no steering left to do.
app.onRequest('alran/session/steer', (params) => params, ({ params }) => {
  if (params.text.includes('delivery')) {
    throw acp.RequestError.internalError({ details: 'Conversation Turn was rejected for x: delivery-closed' });
  }
  throw acp.RequestError.invalidParams(undefined, 'No admitted, active ACP prompt Turn.');
});
app.onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
  const current = get(params.sessionId);
  const text = params.prompt.map((block) => block.text ?? block.name ?? '').join(' ');
  cancelled.delete(current.id);
  current.title ||= text;
  current.history.push({ sessionUpdate: 'user_message_chunk', messageId: `u${++counter}`, content: { type: 'text', text } });
  const send = async (update, keep = true) => {
    if (keep) current.history.push(update);
    await client.notify(acp.methods.client.session.update, { sessionId: current.id, update });
  };
  if (text.includes('permission')) {
    const answer = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: current.id,
      toolCall: { toolCallId: 'p1', title: 'Run rm', rawInput: { command: 'rm -rf build' } },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    await send({ sessionUpdate: 'agent_message_chunk', messageId: `a${++counter}`, content: { type: 'text', text: `You chose ${answer.outcome.optionId ?? 'nothing'}.` } });
  } else if (text.includes('slow')) {
    const messageId = `a${++counter}`;
    for (let i = 1; i <= 200 && !cancelled.has(current.id); i += 1) {
      await send({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: `w${i} ` } }, false);
      await new Promise((done) => setTimeout(done, 25));
    }
  } else {
    await send({ sessionUpdate: 'agent_message_chunk', messageId: `a${++counter}`, content: { type: 'text', text: `Echo: ${text}` } });
  }
  current.updatedAt = Date.now();
  return { stopReason: cancelled.has(current.id) ? 'cancelled' : 'end_turn' };
});
app.onNotification(acp.methods.agent.session.cancel, ({ params }) => cancelled.add(params.sessionId));

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
