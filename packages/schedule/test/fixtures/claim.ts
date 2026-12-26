/** One of several scheduler processes on the same data, all looking at the same moment. */
import { appendFileSync } from 'node:fs';
import path from 'node:path';

import { ScheduleService } from '../../src/service.js';

const [dataDir, now, startAt] = process.argv.slice(2);
const service = new ScheduleService({
  dataDir: dataDir!,
  alran: ['alran'],
  now: () => Number(now),
  autoStart: false,
  spawnRunner: (runId) => appendFileSync(path.join(dataDir!, 'spawned'), `${runId}\n`),
});
// All begin together, however long each took to load.
await new Promise((done) => setTimeout(done, Number(startAt) - Date.now()));
for (let round = 0; round < 5; round += 1) await service.tick();
