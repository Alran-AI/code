import type { BetterSqlite3Instance } from './client.js';

/**
 * Indexes that only make start-up fast; nothing depends on them for being correct.
 *
 * Every start looks for a few rows that are almost never there: root sessions to repair and views
 * left unfinished. The interactive start also lists where every session keeps its history. Without
 * these indexes each look read its whole table, and the columns asked for sit behind the large
 * `record_json`, so with 70,000 sessions a cold start spent seconds there.
 *
 * Deliberately not a migration: an index changes no data and older versions ignore it, while a
 * pending migration first copies the whole database.
 */
const PERFORMANCE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_local_runtime_sessions_type_runtime
     ON local_runtime_sessions(session_type, runtime)`,
  `CREATE INDEX IF NOT EXISTS idx_local_runtime_sessions_runtime_missing
     ON local_runtime_sessions(session_id) WHERE runtime IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_local_runtime_query_view_states_unfinished
     ON local_runtime_query_view_states(session_id) WHERE processing_finished_at_ms IS NULL`,
  // Holds everything the interactive start reads about all sessions, so the table stays closed. The
  // version column is not first: the planner must not take this index for other queries.
  `CREATE INDEX IF NOT EXISTS idx_local_runtime_sessions_history_location
     ON local_runtime_sessions(history_relative_dir, created_at_ms, columnar_version, session_id)`,
];

export function ensurePerformanceIndexes(database: BetterSqlite3Instance): void {
  for (const statement of PERFORMANCE_INDEXES) {
    try {
      database.exec(statement);
    } catch {
      // Another process may hold the write lock, or the disk may be full. The start goes on
      // without the index, only slower, and a later start tries again.
    }
  }
}
