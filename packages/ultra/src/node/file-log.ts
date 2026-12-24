/** The event log as a JSONL file. */

import { closeSync, existsSync, fdatasyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { maskSecretAssignments, maskTokenPatterns } from '@alran/ci-fix';
import type { EngineEvent, EngineEventBody, LogStore } from '../engine/index.js';

const SECRET_NAMES = ['ALRAN_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN'];

/** Removes what looks like a credential from every string of a value. */
export function maskSecrets<T>(value: T): T {
  if (typeof value === 'string') {
    return maskSecretAssignments(maskTokenPatterns(value), SECRET_NAMES) as T;
  }
  if (Array.isArray(value)) return value.map((entry: unknown) => maskSecrets(entry)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, maskSecrets(entry as unknown)]),
    ) as T;
  }
  return value;
}

/**
 * Parses a log. A last line without its newline was cut off by a crash and never
 * counted; anything else that does not parse means the truth is damaged, and
 * guessing would be worse than stopping.
 */
export function parseLog(text: string, name = 'event log', known = 0): { events: EngineEvent[]; bytes: number } {
  const end = text.lastIndexOf('\n') + 1;
  const events: EngineEvent[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    if (line.length === 0) continue;
    let event: EngineEvent;
    try {
      event = JSON.parse(line) as EngineEvent;
    } catch {
      throw new Error(`${name} is damaged at line ${String(known + events.length + 1)}`);
    }
    if (event.seq !== known + events.length + 1) {
      throw new Error(`${name} has a gap: expected event ${String(known + events.length + 1)}, found ${String(event.seq)}`);
    }
    events.push(event);
  }
  return { events, bytes: Buffer.byteLength(text.slice(0, end)) };
}

export function readLog(file: string): readonly EngineEvent[] {
  return existsSync(file) ? parseLog(readFileSync(file, 'utf8'), file).events : [];
}

/** Reads a log that somebody else is writing. Each call reads only what is new. */
export class LogReader {
  private bytes = 0;
  private known = 0;

  constructor(private readonly file: string) {}

  news(): readonly EngineEvent[] {
    if (!existsSync(this.file)) return [];
    const fd = openSync(this.file, 'r');
    try {
      const size = fstatSync(fd).size - this.bytes;
      if (size <= 0) return [];
      const buffer = Buffer.alloc(size);
      const text = buffer.subarray(0, readSync(fd, buffer, 0, size, this.bytes));
      // Up to the last complete line: the rest may end in the middle of a character.
      const { events, bytes } = parseLog(text.subarray(0, text.lastIndexOf(10) + 1).toString('utf8'), this.file, this.known);
      this.bytes += bytes;
      this.known += events.length;
      return events;
    } finally {
      closeSync(fd);
    }
  }
}

/** Only the process that holds the run's lease may open the log for writing. */
export class FileLog implements LogStore {
  private readonly fd: number;
  private events: EngineEvent[];

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    const { events, bytes } = parseLog(existsSync(file) ? readFileSync(file, 'utf8') : '', file);
    this.events = events;
    this.fd = openSync(file, 'a');
    ftruncateSync(this.fd, bytes);
  }

  read(): readonly EngineEvent[] {
    return this.events;
  }

  append(body: EngineEventBody, at: number): EngineEvent {
    const line = JSON.stringify(maskSecrets({ seq: this.events.length + 1, at, ...body }));
    writeSync(this.fd, `${line}\n`);
    // The intent must be on disk before the effect happens, even if power fails.
    fdatasyncSync(this.fd);
    const event = JSON.parse(line) as EngineEvent;
    this.events.push(event);
    return event;
  }

  close(): void {
    closeSync(this.fd);
  }
}
