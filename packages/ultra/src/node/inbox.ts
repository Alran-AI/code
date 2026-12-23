/** Messages to a running supervisor: one file each, so nobody shares a file. */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, watch } from 'node:fs';
import path from 'node:path';
import type { Inbox, InboxMessage } from '../engine/index.js';
import { readJson, writeAtomic } from './run-dir.js';

/** Changes are noticed at once; the poll only covers file systems without events. */
const POLL_MS = 5_000;

export function send(dir: string, message: Omit<InboxMessage, 'id'>, now = Date.now()): string {
  // The time in front keeps messages in order; the random part keeps them apart.
  const id = `${String(now).padStart(15, '0')}-${randomUUID().slice(0, 8)}`;
  writeAtomic(path.join(dir, `${id}.json`), JSON.stringify({ ...message, id }));
  return id;
}

export class FileInbox implements Inbox {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  list(): readonly InboxMessage[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => readJson(path.join(this.dir, name)) as InboxMessage | undefined)
      .filter((message): message is InboxMessage => typeof message?.id === 'string');
  }

  done(id: string): void {
    rmSync(path.join(this.dir, `${id}.json`), { force: true });
  }

  changed(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.list().length > 0) finish();
      };
      const watcher = watch(this.dir, check);
      const timer = setInterval(check, POLL_MS);
      const finish = (): void => {
        watcher.close();
        clearInterval(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      watcher.on('error', () => watcher.close());
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
      else check();
    });
  }
}
