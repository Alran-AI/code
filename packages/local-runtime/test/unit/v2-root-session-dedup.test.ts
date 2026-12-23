import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadBetterSqlite3Module } from '../../src/persistence/better-sqlite3-loader.js';
import type { DatabaseLike } from '../../src/persistence/db.js';
import {
  dedupeRootSessionsSync,
  type RootSessionDedupLogFn,
} from '../../src/persistence/migration/v2-root-session-dedup.js';

type BetterSqlite3Database = {
  prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): unknown;
  };
  exec(sql: string): void;
  close(): void;
};

const LEGACY_TABLE_SQL = `CREATE TABLE local_runtime_sessions (
  session_id TEXT PRIMARY KEY,
  record_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
)`;

const COLUMNAR_TABLE_SQL = `CREATE TABLE local_runtime_sessions (
  session_id TEXT PRIMARY KEY,
  record_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  runtime TEXT,
  session_type TEXT,
  agent_name TEXT,
  archived INTEGER NOT NULL DEFAULT 0
)`;

interface RowSeed {
  sessionId: string;
  record: Record<string, unknown>;
  runtime?: string | null;
  sessionType?: string | null;
  agentName?: string | null;
  archived?: number;
  corruptJson?: boolean;
}

function rootRecord(sessionId: string, agentName: string, updatedAtMs: number): string {
  return JSON.stringify({
    sessionId,
    agentName,
    runtime: 'pi-agent',
    sessionType: 'root',
    archived: false,
    updatedAtMs,
  });
}

function branchRecord(sessionId: string, agentName: string, updatedAtMs: number): string {
  return JSON.stringify({
    sessionId,
    agentName,
    runtime: 'pi-agent',
    sessionType: 'branch',
    archived: false,
    updatedAtMs,
  });
}

function insertRow(db: DatabaseLike, row: RowSeed): void {
  const recordJson = row.corruptJson ? '{not json' : JSON.stringify(row.record);
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('local_runtime_sessions') WHERE name = 'runtime'")
    .get()
    ? 'runtime, session_type, agent_name, archived'
    : null;
  if (columns) {
    db.prepare(
      `INSERT INTO local_runtime_sessions
         (session_id, record_json, updated_at_ms, ${columns})
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.sessionId,
      recordJson,
      typeof row.record.updatedAtMs === 'number' ? row.record.updatedAtMs : 0,
      row.runtime === undefined ? (row.record.runtime as string) : row.runtime,
      row.sessionType === undefined ? (row.record.sessionType as string) : row.sessionType,
      row.agentName === undefined ? (row.record.agentName as string) : row.agentName,
      row.archived ?? (row.record.archived === true ? 1 : 0),
    );
    return;
  }
  db.prepare(
    'INSERT INTO local_runtime_sessions (session_id, record_json, updated_at_ms) VALUES (?, ?, ?)',
  ).run(row.sessionId, recordJson, typeof row.record.updatedAtMs === 'number' ? row.record.updatedAtMs : 0);
}

function readRecord(db: DatabaseLike, sessionId: string): Record<string, unknown> {
  const row = db
    .prepare('SELECT record_json AS recordJson FROM local_runtime_sessions WHERE session_id = ?')
    .get(sessionId) as { recordJson?: string } | undefined;
  return row?.recordJson ? (JSON.parse(row.recordJson) as Record<string, unknown>) : {};
}

describe('dedupeRootSessionsSync candidate scan', () => {
  let BetterSqlite3: new (file: string) => BetterSqlite3Database;
  let dataDir: string;
  let dbPath: string;
  let db: BetterSqlite3Database;
  let logs: Array<{ event: string; payload: Record<string, unknown> }>;
  let now: number;

  beforeEach(() => {
    const module = loadBetterSqlite3Module<new (file: string) => BetterSqlite3Database>();
    BetterSqlite3 = (module as { default?: new (file: string) => BetterSqlite3Database }).default ?? module;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alran-dedup-'));
    dbPath = path.join(dataDir, 'runtime.sqlite');
    db = new BetterSqlite3(dbPath);
    logs = [];
    now = 1_000_000;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const log: RootSessionDedupLogFn = (event, payload) => {
    logs.push({ event, payload });
  };

  const run = () => dedupeRootSessionsSync({ db: db as unknown as DatabaseLike, dataDir, nowMs: () => now, log });

  const scanLog = () => logs.find((entry) => entry.event === 'scan')?.payload;

  it('dedupes multi-root agents through the column-filtered fast path', () => {
    db.exec(COLUMNAR_TABLE_SQL);
    insertRow(db, { sessionId: 'r1', record: JSON.parse(rootRecord('r1', 'alpha', 100)) });
    insertRow(db, { sessionId: 'r2', record: JSON.parse(rootRecord('r2', 'alpha', 200)) });
    insertRow(db, { sessionId: 'b1', record: JSON.parse(branchRecord('b1', 'alpha', 150)) });
    insertRow(db, { sessionId: 'r3', record: JSON.parse(rootRecord('r3', 'beta', 300)) });

    const result = run();

    expect(scanLog()?.scan).toBe('column-filtered');
    expect(result.deduped).toHaveLength(1);
    expect(result.deduped[0]).toMatchObject({
      agentName: 'alpha',
      keptSessionId: 'r2',
      decisionBasis: 'freshest',
      demotedSessionIds: ['r1'],
    });
    // The demoted row flips to branch; the keeper stays a root.
    expect(readRecord(db, 'r1').sessionType).toBe('branch');
    expect(readRecord(db, 'r2').sessionType).toBe('root');
    expect(result.errors).toEqual([]);
  });

  it('produces the same decisions as the full scan on the same logical data', () => {
    const seeds: RowSeed[] = [
      { sessionId: 'r1', record: JSON.parse(rootRecord('r1', 'alpha', 100)) },
      { sessionId: 'r2', record: JSON.parse(rootRecord('r2', 'alpha', 200)) },
      { sessionId: 'r3', record: JSON.parse(rootRecord('r3', 'alpha', 50)) },
      { sessionId: 'b1', record: JSON.parse(branchRecord('b1', 'alpha', 250)) },
      { sessionId: 'r4', record: JSON.parse(rootRecord('r4', 'beta', 300)) },
      { sessionId: 'n1', record: { sessionId: 'n1', runtime: 'other', sessionType: 'root' } },
    ];

    db.exec(LEGACY_TABLE_SQL);
    for (const seed of seeds) insertRow(db, seed);
    const fullScan = run();
    expect(scanLog()?.scan).toBe('full');

    db.exec('DROP TABLE local_runtime_sessions');
    db.exec(COLUMNAR_TABLE_SQL);
    for (const seed of seeds) insertRow(db, seed);
    logs = [];
    const fastScan = run();
    expect(scanLog()?.scan).toBe('column-filtered');

    expect(fastScan.deduped).toEqual(fullScan.deduped);
    expect(fastScan.errors).toEqual(fullScan.errors);
  });

  it('falls back to the full scan when a row has NULL storage columns', () => {
    db.exec(COLUMNAR_TABLE_SQL);
    insertRow(db, { sessionId: 'r1', record: JSON.parse(rootRecord('r1', 'alpha', 100)) });
    insertRow(db, { sessionId: 'r2', record: JSON.parse(rootRecord('r2', 'alpha', 200)) });
    // A legacy writer left this row without the denormalized columns.
    insertRow(db, {
      sessionId: 'nullrow',
      record: { sessionId: 'nullrow', sessionType: 'branch' },
      runtime: null,
      sessionType: null,
      agentName: null,
    });

    const result = run();

    expect(scanLog()?.scan).toBe('full');
    expect(result.deduped).toHaveLength(1);
    expect(result.deduped[0]).toMatchObject({ agentName: 'alpha', keptSessionId: 'r2' });
  });

  it('falls back to the full scan when the storage columns are missing', () => {
    db.exec(LEGACY_TABLE_SQL);
    insertRow(db, { sessionId: 'r1', record: JSON.parse(rootRecord('r1', 'alpha', 100)) });
    insertRow(db, { sessionId: 'r2', record: JSON.parse(rootRecord('r2', 'alpha', 200)) });

    const result = run();

    expect(scanLog()?.scan).toBe('full');
    expect(result.deduped).toHaveLength(1);
    expect(result.deduped[0]).toMatchObject({ agentName: 'alpha', keptSessionId: 'r2' });
  });

  it('reports a parse error for a corrupt row the columns mark as a root candidate', () => {
    db.exec(COLUMNAR_TABLE_SQL);
    insertRow(db, {
      sessionId: 'corrupt',
      record: {},
      corruptJson: true,
      runtime: 'pi-agent',
      sessionType: 'root',
      agentName: 'alpha',
    });

    const result = run();

    expect(scanLog()?.scan).toBe('column-filtered');
    expect(result.errors.join('\n')).toContain('session-row-parse:corrupt');
    expect(logs.some((entry) => entry.event === 'error' && entry.payload.stage === 'session-row-parse')).toBe(
      true,
    );
  });

  it('keeps the no-table behavior unchanged', () => {
    const result = run();
    expect(scanLog()).toMatchObject({ sessionsScanned: 0, agentsWithRoot: 0, multiRootAgents: 0 });
    expect(result.deduped).toEqual([]);
  });
});