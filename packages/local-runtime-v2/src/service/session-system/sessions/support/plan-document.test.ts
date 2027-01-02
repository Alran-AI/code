import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPlanDocumentOwner, type CreatePlanDocumentOwnerOptions } from './plan-document.js';

const BACKUP = '.plan.md.plan-entry-backup';

describe('reconcilePreparedDrafts', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'alran-plan-drafts-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const identity = (sessionId: string) => ({
    sessionId,
    createdAtMs: 0,
    historyRelativeDir: `1970/01/01/${sessionId}`,
  });
  const artifact = (sessionId: string, name: string) =>
    join(dataDir, 'v2', 'sessions', '1970', '01', '01', sessionId, 'artifacts', name);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  it('settles the leftover backups among many sessions and leaves the others alone', async () => {
    // More sessions than are looked at in one batch, with the leftovers far apart.
    const identities = Array.from({ length: 600 }, (_, index) => identity(`s${index}`));
    write(artifact('s3', 'plan.md'), 'draft');
    write(artifact('s3', BACKUP), 'before the draft');
    write(artifact('s599', 'plan.md'), 'kept draft');
    write(artifact('s599', BACKUP), 'older');
    const asked: string[] = [];

    const owner = createPlanDocumentOwner({
      dataDir,
      sessions: {
        listHistoryIdentities: async () => identities,
        get: async (sessionId: string) => ({ ...identity(sessionId), updatedAtMs: 0 }),
      },
      modes: {
        get: async (sessionId: string) => {
          asked.push(sessionId);
          return sessionId === 's599' ? 'plan' : 'default';
        },
      },
    } as unknown as CreatePlanDocumentOwnerOptions);
    await owner.reconcilePreparedDrafts();

    expect(asked).toEqual(['s3', 's599']);
    // Plan mode was left: the draft is undone.
    expect(readFileSync(artifact('s3', 'plan.md'), 'utf8')).toBe('before the draft');
    // Still in plan mode: the draft stays.
    expect(readFileSync(artifact('s599', 'plan.md'), 'utf8')).toBe('kept draft');
    expect(existsSync(artifact('s3', BACKUP))).toBe(false);
    expect(existsSync(artifact('s599', BACKUP))).toBe(false);
  });
});
