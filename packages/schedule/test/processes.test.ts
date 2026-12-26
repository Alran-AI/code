/** Several real processes on the same data: a due time still starts one run. */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import { ScheduleService } from '../src/service.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = fileURLToPath(new URL('./fixtures/claim.ts', import.meta.url));

it('claims every due time once across six processes', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'alran-claim-'));
  try {
    const then = Date.parse('2027-01-04T08:00:00Z');
    const service = new ScheduleService({ dataDir: dir, alran: ['alran'], now: () => then, autoStart: false });
    service.configure({ maxParallel: 16 });
    for (let n = 0; n < 8; n += 1) {
      await service.create({ name: `s${n}`, cwd: dir, kind: 'prompt', text: 'x', timeLimit: '1m', every: '1h' });
    }
    const startAt = Date.now() + 4_000;
    const env = { ...process.env, TSX_TSCONFIG_PATH: path.join(root, 'tsconfig.standalone.json') };
    await Promise.all(
      Array.from({ length: 6 }, () =>
        promisify(execFile)(process.execPath, ['--import', 'tsx', script, dir, String(then + 3_600_000), String(startAt)], { cwd: root, env }),
      ),
    );
    const spawned = readFileSync(path.join(dir, 'spawned'), 'utf8').trim().split('\n');
    expect(spawned).toHaveLength(8);
    expect(new Set(spawned.map((id) => id.slice(0, 9))).size).toBe(8);
    expect(service.runs(undefined, 100)).toHaveLength(8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
