import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { AppDb } from '../../../../infra/db/client.js';
import { createSessionUsageRepository } from './drizzle.js';

interface SqliteDatabase {
  exec(sql: string): void;
  close(): void;
}

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as new (filename: string) => SqliteDatabase;

describe('session usage SQL aggregation', () => {
  let sqlite: SqliteDatabase | undefined;

  afterEach(() => {
    sqlite?.close();
    sqlite = undefined;
  });

  function createRepository() {
    sqlite = new Database(':memory:');
    sqlite.exec(
      'CREATE TABLE local_runtime_token_usage (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'session_id TEXT NOT NULL, agent_name TEXT NOT NULL, framework_type TEXT NOT NULL, ' +
        'turn_id TEXT, model TEXT, ts INTEGER NOT NULL, input_tokens INTEGER NOT NULL, ' +
        'output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, ' +
        'cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, ' +
        'cost_usd REAL, raw TEXT)',
    );
    const db = drizzle({ client: sqlite as never }) as AppDb;
    return createSessionUsageRepository({ db });
  }

  it('counts unique committed turns instead of assistant usage rows', async () => {
    const usage = createRepository();
    const base = {
      sessionId: 'session-1',
      agentName: 'agent-1',
      frameworkType: 'pi-agent',
      model: 'custom_provider:relay/vendor/model',
      ts: 1_796_567_927_000,
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null,
      raw: null,
    } as const;

    await usage.append({ ...base, turnId: 'turn-1' });
    await usage.append({ ...base, turnId: 'turn-1', ts: base.ts + 1 });
    await usage.append({ ...base, turnId: 'turn-2', ts: base.ts + 2 });

    await expect(usage.summarizeBySession('session-1')).resolves.toMatchObject({
      inputTokens: 30,
      outputTokens: 15,
      totalTokens: 45,
      turns: 2,
    });
  });

  it('keeps unknown cost absent and reports a configured zero cost as zero', async () => {
    const usage = createRepository();
    const base = {
      sessionId: 'session-1',
      agentName: 'agent-1',
      frameworkType: 'pi-agent',
      turnId: 'turn-1',
      model: 'custom_provider:relay/vendor/model',
      ts: 1_796_567_927_000,
      inputTokens: 1,
      outputTokens: 1,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      raw: null,
    } as const;

    await usage.append({ ...base, costUsd: null });
    await expect(usage.summarizeBySession('session-1')).resolves.not.toHaveProperty('costUsd');

    await usage.append({ ...base, turnId: 'turn-2', costUsd: 0 });
    await expect(usage.summarizeBySession('session-1')).resolves.toMatchObject({ costUsd: 0 });
  });
});
