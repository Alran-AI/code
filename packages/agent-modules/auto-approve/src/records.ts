/**
 * Decision records — append-only log with a hash chain (Design §14.1,
 * AUTO-20).
 *
 * Storage: `<dataDir>/auto-approve/decisions.jsonl`, one JSON record per
 * line. Each record carries `prev_hash` (hash of the previous line) and its
 * own `hash` (sha256 of the canonical line content + prev_hash). The chain
 * is verified by `verify()`; a broken index is the first manipulation
 * point.
 *
 * Records are masked before they hit disk (secrets never leave the mask).
 */

import { createHash } from 'node:crypto';
import { readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { maskSecrets } from './mask.js';
import type { DecisionRecord } from './types.js';

const GENESIS_HASH = '0'.repeat(64);

export function recordPath(dataDir: string): string {
  return join(dataDir, 'auto-approve', 'decisions.jsonl');
}

function hashOf(lineContent: string, prevHash: string): string {
  return createHash('sha256').update(`${prevHash}\n${lineContent}`).digest('hex');
}

/** Canonical line for hashing: the record with prev_hash/hash removed. */
function contentFor(record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): string {
  const { prev_hash: _p, hash: _h, ...rest } = record as DecisionRecord;
  return JSON.stringify(rest);
}

/**
 * Compute the full record for an input record: fills `prev_hash` (from the
 * last line on disk) and `hash`.
 */
export function chainRecord(
  path: string,
  record: Omit<DecisionRecord, 'prev_hash' | 'hash'>,
): DecisionRecord {
  let prevHash = GENESIS_HASH;
  try {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8');
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      const last = lines[lines.length - 1];
      if (last) {
        try {
          const parsed = JSON.parse(last) as DecisionRecord;
          if (typeof parsed.hash === 'string' && parsed.hash.length === 64) {
            prevHash = parsed.hash;
          }
        } catch {
          // Unparseable last line: start a new chain segment (verify() will flag it).
        }
      }
    }
  } catch {
    // No file yet.
  }
  const line = contentFor(record);
  const hash = hashOf(line, prevHash);
  const full: DecisionRecord = { ...record, prev_hash: prevHash, hash };
  return full;
}

export function appendRecord(path: string, record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): DecisionRecord {
  const full = chainRecord(path, record);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(full)}\n`, 'utf8');
  return full;
}

export function readAllRecords(path: string): DecisionRecord[] {
  try {
    if (!existsSync(path)) return [];
    const content = readFileSync(path, 'utf8');
    const out: DecisionRecord[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as DecisionRecord);
      } catch {
        // Skip unparseable lines (they show up in verify()).
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Verify the hash chain. Returns the index of the first broken record, or
 * null when the whole chain is intact (AUTO-20).
 */
export function verifyChain(path: string): number | null {
  const records = readAllRecords(path);
  let prev = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.prev_hash !== prev) return i;
    const { prev_hash: _p, hash: _h, ...rest } = r;
    const expected = hashOf(JSON.stringify(rest), prev);
    if (r.hash !== expected) return i;
    prev = r.hash;
  }
  return null;
}

export function findRecordById(path: string, id: string): DecisionRecord | undefined {
  return readAllRecords(path).find((r) => r.id === id);
}

// ────────────────────────────────────────────────────────────────────────────
// Stats (alran auto stats)
// ────────────────────────────────────────────────────────────────────────────

export interface DecisionStats {
  total: number;
  byOutcome: Record<string, number>;
  byStage: Record<string, number>;
  blocksByCategory: Record<string, number>;
  /** Asks per 100 decisions (the "Freigabe-Abfragen pro 100 Tool-Calls" metric). */
  asksPer100: number;
  reviewerCalls: number;
  reviewerCostUsd: number;
  s1LatencyP50Ms: number | null;
  s1LatencyP95Ms: number | null;
}

export function computeStats(records: DecisionRecord[]): DecisionStats {
  const byOutcome: Record<string, number> = {};
  const byStage: Record<string, number> = {};
  const blocksByCategory: Record<string, number> = {};
  const latencies: number[] = [];
  let reviewerCalls = 0;
  let reviewerCostUsd = 0;
  let asks = 0;

  for (const r of records) {
    byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
    byStage[r.stage] = (byStage[r.stage] ?? 0) + 1;
    if (r.outcome === 'ask') asks += 1;
    if (r.outcome === 'deny' && r.category) {
      blocksByCategory[r.category] = (blocksByCategory[r.category] ?? 0) + 1;
    }
    if (r.reviewer?.s1) {
      reviewerCalls += 1;
      reviewerCostUsd += r.reviewer.cost_usd ?? 0;
      latencies.push(r.reviewer.s1.latencyMs);
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? null;

  return {
    total: records.length,
    byOutcome,
    byStage,
    blocksByCategory,
    asksPer100: records.length === 0 ? 0 : (asks / records.length) * 100,
    reviewerCalls,
    reviewerCostUsd: Math.round(reviewerCostUsd * 1e6) / 1e6,
    s1LatencyP50Ms: pct(0.5),
    s1LatencyP95Ms: pct(0.95),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Store implementation (in-memory + file-backed)
// ────────────────────────────────────────────────────────────────────────────

import type { DecisionRecordStore } from './types.js';

export class FileDecisionRecordStore implements DecisionRecordStore {
  private readonly path: string;
  private memory: DecisionRecord[] | null = null;

  constructor(dataDir: string) {
    this.path = recordPath(dataDir);
  }

  get pathForTest(): string {
    return this.path;
  }

  async append(record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): Promise<DecisionRecord> {
    const masked = maskRecord(record);
    const full = appendRecord(this.path, masked);
    this.memory = null; // invalidate cache
    return full;
  }

  async verify(): Promise<number | null> {
    return verifyChain(this.path);
  }

  async readAll(): Promise<DecisionRecord[]> {
    if (this.memory) return this.memory;
    this.memory = readAllRecords(this.path);
    return this.memory;
  }

  async findById(id: string): Promise<DecisionRecord | undefined> {
    return findRecordById(this.path, id);
  }
}

export class MemoryDecisionRecordStore implements DecisionRecordStore {
  private records: DecisionRecord[] = [];

  async append(record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): Promise<DecisionRecord> {
    let prev = GENESIS_HASH;
    if (this.records.length > 0) {
      prev = this.records[this.records.length - 1]!.hash;
    }
    const line = contentFor(record);
    const full: DecisionRecord = { ...record, prev_hash: prev, hash: hashOf(line, prev) };
    this.records.push(full);
    return full;
  }

  async verify(): Promise<number | null> {
    let prev = GENESIS_HASH;
    for (let i = 0; i < this.records.length; i++) {
      const r = this.records[i]!;
      if (r.prev_hash !== prev) return i;
      const { prev_hash: _p, hash: _h, ...rest } = r;
      if (r.hash !== hashOf(JSON.stringify(rest), prev)) return i;
      prev = r.hash;
    }
    return null;
  }

  async readAll(): Promise<DecisionRecord[]> {
    return [...this.records];
  }

  async findById(id: string): Promise<DecisionRecord | undefined> {
    return this.records.find((r) => r.id === id);
  }
}

/** Mask every string field before the record touches disk. */
function maskRecord(record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): Omit<DecisionRecord, 'prev_hash' | 'hash'> {
  const clone: Record<string, unknown> = { ...record };
  for (const [k, v] of Object.entries(clone)) {
    if (typeof v === 'string') {
      const { masked } = maskSecrets(v);
      clone[k] = masked;
    }
  }
  const action = record.action as unknown as Record<string, unknown>;
  if (action && typeof action === 'object') {
    const maskedAction: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(action)) {
      maskedAction[k] = typeof v === 'string' ? maskSecrets(v).masked : v;
    }
    clone.action = maskedAction;
  }
  return clone as Omit<DecisionRecord, 'prev_hash' | 'hash'>;
}

/**
 * A decision record is immutable once written. If a caller needs a new
 * record (e.g. after the human answered), it appends a new record that
 * references the same digest.
 */
