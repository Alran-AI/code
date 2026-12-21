/**
 * The append-only local Link message log.
 *
 * Every message (and every notice/error) gets one JSON line with time,
 * sender, receiver, outcome and the redacted text. The file is 0600 next to
 * the registry root; `alran link log` reads it.
 */

import type { LinkLogRecord } from './types.js';
import { redactSecrets } from './redact.js';
import type { LinkRegistryFs } from './registry.js';
import { nodeLinkRegistryFs } from './registry.js';

export class LinkLogger {
  constructor(
    readonly path: string,
    private readonly fs: LinkRegistryFs = nodeLinkRegistryFs(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  append(record: Omit<LinkLogRecord, 'ts'> & { ts?: number }): void {
    const full: LinkLogRecord = {
      ...record,
      ts: record.ts ?? this.now(),
      text:
        record.text === undefined
          ? undefined
          : redactSecrets(record.text).slice(0, 32_768),
    };
    this.fs.append(this.path, JSON.stringify(full) + '\n', 0o600);
  }

  tail(count: number): LinkLogRecord[] {
    let raw: string;
    try {
      raw = this.fs.read(this.path);
    } catch {
      return [];
    }
    const lines = raw.split('\n').filter((l) => l.length > 0);
    const records: LinkLogRecord[] = [];
    for (const line of lines.slice(-count)) {
      try {
        const parsed = JSON.parse(line) as LinkLogRecord;
        if (parsed && typeof parsed.ts === 'number') records.push(parsed);
      } catch {
        // skip torn/malformed lines
      }
    }
    return records.reverse();
  }

  readAll(): LinkLogRecord[] {
    return this.tail(Number.MAX_SAFE_INTEGER);
  }
}
