/**
 * What only the web knows: pins, renames, archive marks, preferences and saved
 * prompts. Sessions themselves stay where ACP keeps them.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { LegacyWebSchedule } from '@alran/schedule';

import type { Bootstrap, SavedPrompt } from '../shared/protocol.js';

export interface SessionMark {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface WebMeta {
  sessions: Record<string, SessionMark>;
  projects: string[];
  preferences: Bootstrap['preferences'];
  prompts: SavedPrompt[];
  /** Kept by versions before `@alran/schedule`; moved there when the server starts. */
  schedules: LegacyWebSchedule[];
  /** Output speed measured for turns started here: `day model` to sum and count. */
  rates: Record<string, { sum: number; count: number }>;
}

const empty = (): WebMeta => ({
  sessions: {},
  projects: [],
  preferences: {},
  prompts: [],
  schedules: [],
  rates: {},
});

/** Beyond this a project list helps nobody, and it travels to every browser. */
const MAX_PROJECTS = 100;

export class MetaStore {
  private readonly file: string;
  private data: WebMeta;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'meta.json');
    this.data = empty();
    try {
      this.data = { ...empty(), ...(JSON.parse(readFileSync(this.file, 'utf8')) as Partial<WebMeta>) };
      this.data.projects = this.data.projects.slice(-MAX_PROJECTS);
    } catch (error) {
      // A missing file is the first start. A damaged one is set aside, not overwritten.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        try {
          renameSync(this.file, `${this.file}.broken-${Date.now()}`);
        } catch {
          // It stays where it is and is replaced on the next change.
        }
      }
    }
  }

  get value(): Readonly<WebMeta> {
    return this.data;
  }

  change(edit: (meta: WebMeta) => void): void {
    edit(this.data);
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  mark(sessionId: string, patch: SessionMark): void {
    this.change((meta) => {
      const next = { ...meta.sessions[sessionId], ...patch };
      if (next.title === '') delete next.title;
      if (!next.pinned) delete next.pinned;
      if (!next.archived) delete next.archived;
      if (Object.keys(next).length) meta.sessions[sessionId] = next;
      else delete meta.sessions[sessionId];
    });
  }

  /** Remembers the folders used lately, the latest last. Callers give the oldest first. */
  seeProjects(cwds: Iterable<string>): void {
    const recent = new Set(this.data.projects);
    for (const cwd of cwds) {
      recent.delete(cwd);
      recent.add(cwd);
    }
    const kept = [...recent].slice(-MAX_PROJECTS);
    if (kept.join('\n') !== this.data.projects.join('\n')) this.change((meta) => (meta.projects = kept));
  }
}
