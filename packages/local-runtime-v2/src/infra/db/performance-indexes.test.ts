import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { dedupeRootSessionsSync } from '../../../../local-runtime/src/persistence/migration/v2-root-session-dedup.js';
import { DatabaseClient } from './client.js';
import { initializeDatabase } from './initialize.js';
import { queryCollapseViewStates } from './schema/query-collapse.js';
import { sessions } from './schema/sessions.js';

describe('start-up queries', () => {
  let dataDir: string;
  let client: DatabaseClient;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'alran-db-indexes-'));
    client = new DatabaseClient({ dataDir });
    await initializeDatabase({ database: client, dataDir });
  });

  afterEach(() => {
    client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /**
   * The plan steps that read a whole table. A scan through an index reads every row too, unless the
   * index is one of the partial ones that only holds the rows asked for.
   */
  function fullReads(sql: string, parameters: unknown[] = []): string[] {
    return client.rawDb
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...parameters)
      .map((step) => (step as { detail: string }).detail)
      .filter((detail) => detail.startsWith('SCAN ') && !/_(?:missing|unfinished)$/u.test(detail));
  }

  it('looks for root sessions to deduplicate without reading every session', () => {
    const prepared: string[] = [];
    const recording = {
      prepare: (sql: string) => {
        prepared.push(sql);
        return client.rawDb.prepare(sql);
      },
    };
    dedupeRootSessionsSync({
      db: recording as unknown as Parameters<typeof dedupeRootSessionsSync>[0]['db'],
      dataDir,
      nowMs: Date.now,
      log: () => undefined,
    });

    const search = prepared.find((sql) => sql.includes('record_json AS recordJson'));
    expect(search).toBeDefined();
    expect(fullReads(search!)).toEqual([]);
  });

  it('looks for root sessions to repair without reading every session', () => {
    const query = client.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.columnarVersion, 3),
          eq(sessions.runtime, 'pi-agent'),
          eq(sessions.sessionType, 'root'),
          eq(sessions.sessionKind, 'conversation'),
          eq(sessions.archived, 0),
          eq(sessions.isDefaultWorkspace, 1),
        ),
      )
      .toSQL();
    expect(fullReads(query.sql, query.params)).toEqual([]);
  });

  it('lists the history locations from an index, without opening the sessions', () => {
    const query = client.db
      .select({
        sessionId: sessions.sessionId,
        createdAtMs: sessions.createdAtMs,
        historyRelativeDir: sessions.historyRelativeDir,
      })
      .from(sessions)
      .where(and(eq(sessions.columnarVersion, 3), isNotNull(sessions.createdAtMs)))
      .toSQL();
    const plan = client.rawDb.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params);
    expect((plan[0] as { detail: string }).detail).toContain('COVERING INDEX');
  });

  it('looks for unfinished views without reading every view', () => {
    const query = client.db
      .select()
      .from(queryCollapseViewStates)
      .where(isNull(queryCollapseViewStates.processingFinishedAtMs))
      .toSQL();
    expect(fullReads(query.sql, query.params)).toEqual([]);
  });
});
