/** The Schedules page and its API. Everything is done by `@alran/schedule`. */
import {
  ensureDaemon,
  importWebSchedules,
  ScheduleError,
  stopDaemon,
  type ScheduleInput,
  type ScheduleService,
} from '@alran/schedule';

import { HttpError, type Router } from './http.js';
import type { MetaStore } from './meta.js';

export interface ScheduleRoutes {
  readonly router: Router;
  readonly schedules: ScheduleService;
  /** An existing folder as an absolute path, checked without blocking. */
  readonly directory: (value: unknown) => Promise<string>;
  /** Remembers a folder, so that the Ultra runs in it are listed. */
  readonly sawProject: (folder: string) => void;
}

const STATUS = { invalid: 400, 'not-found': 404, conflict: 409 } as const;

/** What the core says is meant for the person, not a broken server. */
export async function explained<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ScheduleError) throw new HttpError(STATUS[error.code], error.message);
    throw error;
  }
}

/** One-time schedules this web server kept itself move into the shared store. */
export async function takeOverSchedules(
  schedules: ScheduleService,
  meta: MetaStore,
  log: (line: string) => void,
  autoStart: boolean,
): Promise<void> {
  const legacy = meta.value.schedules;
  if (legacy.length) {
    const moved = new Set(importWebSchedules(schedules, legacy));
    meta.change((value) => (value.schedules = value.schedules.filter((entry) => !moved.has(entry.id))));
    log(`moved ${moved.size} of ${legacy.length} schedules of the web into the scheduler`);
  }
  // Starting the web server is how web schedules used to run; keep it so.
  if (autoStart && schedules.list().some((entry) => entry.enabled && entry.nextAt !== null)) {
    await ensureDaemon({ dataDir: schedules.dataDir, alran: schedules.alran });
  }
}

export function registerScheduleRoutes({ router, schedules, directory, sawProject }: ScheduleRoutes): void {
  /** The folder is read like every other folder of the web: relative to home, `~` allowed. */
  const input = async (body: Record<string, unknown>): Promise<ScheduleInput> => {
    const cwd = typeof body.cwd === 'string' ? await directory(body.cwd) : undefined;
    if (cwd) sawProject(cwd);
    return { ...(body as ScheduleInput), ...(cwd ? { cwd } : {}) };
  };

  router.get('/api/schedules', () => explained(() => schedules.overview()));
  router.post('/api/schedules', async (c) => {
    const body = await input(await c.body());
    return explained(() => schedules.create(body));
  });
  router.get('/api/schedules/:id', (c) =>
    explained(() => {
      const schedule = schedules.get(c.params.id!);
      return { schedule, runs: schedules.runs(schedule.id, 50) };
    }),
  );
  router.post('/api/schedules/:id', async (c) => {
    const body = await input(await c.body());
    return explained(() => schedules.update(c.params.id!, body));
  });
  router.delete('/api/schedules/:id', (c) =>
    explained(() => ({ deleted: schedules.remove(c.params.id!, { force: c.query.get('force') === '1' }).id })),
  );
  router.post('/api/schedules/:id/run', (c) => explained(() => schedules.runNow(c.params.id!)));

  router.get('/api/schedule-runs/:runId', (c) =>
    explained(() => ({ run: schedules.run(c.params.runId!), log: schedules.log(c.params.runId!) })),
  );
  router.post('/api/schedule-runs/:runId/cancel', (c) => explained(() => schedules.cancel(c.params.runId!)));

  router.post('/api/scheduler', async (c) => {
    const { action, maxParallel } = await c.body();
    return explained(async () => {
      if (action === 'start') await ensureDaemon({ dataDir: schedules.dataDir, alran: schedules.alran });
      else if (action === 'stop') await stopDaemon(schedules.dataDir);
      else if (action !== undefined) throw new ScheduleError('The action is "start" or "stop".');
      if (maxParallel !== undefined) schedules.configure({ maxParallel });
      return schedules.overview();
    });
  });
}
