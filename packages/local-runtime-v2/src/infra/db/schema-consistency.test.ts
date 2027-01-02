import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type BetterSqlite3Instance, DatabaseClient } from './client.js';
import { initializeDatabase } from './initialize.js';
import { assertDatabaseSchemaConsistent } from './schema-consistency.js';

describe('assertDatabaseSchemaConsistent', () => {
  let dataDir: string;
  let client: DatabaseClient;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'alran-db-schema-'));
    client = new DatabaseClient({ dataDir });
    await initializeDatabase({ database: client, dataDir });
  });

  afterEach(() => {
    client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('prepares every question once and asks anew on the next run', () => {
    const database = client.rawDb;
    const prepared: string[] = [];
    const counting = {
      prepare: (sql: string) => {
        prepared.push(sql);
        return database.prepare(sql);
      },
    } as unknown as BetterSqlite3Instance;

    assertDatabaseSchemaConsistent(counting);
    expect(prepared.length).toBeGreaterThan(0);
    expect(prepared.length).toBe(new Set(prepared).size);

    database.exec('DROP INDEX idx_local_runtime_sessions_updated_at');
    expect(() => assertDatabaseSchemaConsistent(counting)).toThrow(
      'idx_local_runtime_sessions_updated_at',
    );
  });
});
