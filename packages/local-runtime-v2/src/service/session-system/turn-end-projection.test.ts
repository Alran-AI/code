import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseClient } from '../../infra/db/client.js';
import { initializeDatabase } from '../../infra/db/initialize.js';
import { createSessionSystemAgentProjection } from './agent-projection.js';
import type { MessageRepository } from './messages/repo/contract.js';
import { createMessageRepository } from './messages/repo/drizzle.js';

let dataDir: string;
let database: DatabaseClient;
let messages: MessageRepository;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'turn-end-'));
  database = new DatabaseClient({ dataDir });
  await initializeDatabase({ database, dataDir });
  messages = createMessageRepository({ db: database.db });
});
afterEach(async () => {
  database.close();
  await rm(dataDir, { recursive: true, force: true });
});

const say = (turnId: string, id: string, role = 'assistant') =>
  messages.upsert({ sessionId: 's', turnId, message: { msg_id: id, role: role as never, msg_content: id } });
const ids = async (...query: Parameters<MessageRepository['listTurn']>) =>
  (await messages.listTurn(...query)).map(({ msg_id }) => msg_id);
const canonical = async (turnId: string) =>
  (await messages.listTurn('s', turnId)).flatMap((message) => {
    const id = Reflect.get(message, 'canonical_message_id');
    return id ? [[message.msg_id, id]] : [];
  });

function projection() {
  const listTurn = vi.spyOn(messages, 'listTurn');
  const { messages: projected } = createSessionSystemAgentProjection({ messages } as never);
  const commit = (...identities: string[]) =>
    projected.projectHistoryCommitted({
      context: { sessionId: 's', turnId: 't' },
      change: {
        reason: 'messageDelta',
        messages: identities.map(() => ({ role: 'assistant' })),
        committedIdentityVector: ['earlier', ...identities],
        operation: { kind: 'append' },
      },
    } as never);
  return { listTurn, commit };
}

describe('the end of a turn', () => {
  it('is read on its own, oldest first', async () => {
    for (let index = 0; index < 5; index += 1) await say('t', `m${index}`);
    await say('other', 'x');
    expect(await ids('s', 't', { last: 2 })).toEqual(['m3', 'm4']);
    expect(await ids('s', 't', { last: 9 })).toEqual(await ids('s', 't'));
    expect(await ids('s', 'none', { last: 2 })).toEqual([]);
  });

  it('is all that a committed answer needs, however long the turn is', async () => {
    for (let index = 0; index < 60; index += 1) await say('t', `m${index}`);
    const { listTurn, commit } = projection();
    await commit('c58', 'c59');
    expect(listTurn.mock.calls).toEqual([['s', 't', { last: 18 }]]);
    listTurn.mockRestore();
    expect(await canonical('t')).toEqual([['m58', 'c58'], ['m59', 'c59']]);
  });

  it('is not enough when many other messages follow the answer', async () => {
    await say('t', 'answer');
    for (let index = 0; index < 30; index += 1) await say('t', `u${index}`, 'user');
    const { listTurn, commit } = projection();
    await commit('c');
    expect(listTurn).toHaveBeenCalledTimes(2);
    listTurn.mockRestore();
    expect(await canonical('t')).toEqual([['answer', 'c']]);
  });
});
