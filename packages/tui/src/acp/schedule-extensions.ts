/**
 * `alran/schedule/*`: the same schedules as `alran schedule`, for ACP clients.
 * They belong to the machine, not to an attached Session.
 */
import * as acp from '@agentclientprotocol/sdk';
import { checkInput, ScheduleError, type ScheduleInput, type ScheduleService } from '@alran/schedule';

export const TUI_ACP_SCHEDULE_METHODS = [
  'alran/schedule/list',
  'alran/schedule/get',
  'alran/schedule/create',
  'alran/schedule/update',
  'alran/schedule/set_enabled',
  'alran/schedule/delete',
  'alran/schedule/run',
  'alran/schedule/history',
  'alran/schedule/log',
  'alran/schedule/cancel',
  'alran/schedule/configure',
] as const;

const MAX_HISTORY = 200;

export interface RegisterTuiAcpScheduleOptions {
  readonly app: acp.AgentApp;
  readonly schedules: () => ScheduleService;
  readonly assertAuthenticated: () => Promise<void>;
}

type Params = Record<string, unknown>;

export function registerTuiAcpScheduleExtensions(options: RegisterTuiAcpScheduleOptions): void {
  const on = <P>(
    method: (typeof TUI_ACP_SCHEDULE_METHODS)[number],
    parse: (params: Params) => P,
    handle: (schedules: ScheduleService, params: P) => unknown,
  ): void => {
    options.app.onRequest(
      method,
      (value: unknown) => explained(() => parse(record(value))),
      async ({ params }) => {
        await options.assertAuthenticated();
        try {
          return (await handle(options.schedules(), params)) as Params;
        } catch (error) {
          throw asRequestError(error);
        }
      },
    );
  };

  on('alran/schedule/list', () => ({}), (schedules) => schedules.overview());
  on('alran/schedule/get', ({ id }) => ({ id: text(id, 'id') }), (schedules, { id }) => {
    const schedule = schedules.get(id);
    return { schedule, runs: schedules.runs(schedule.id, 20) };
  });
  on('alran/schedule/create', (params) => checkInput(params.schedule), async (schedules, input: ScheduleInput) => ({
    schedule: await schedules.create(input),
  }));
  on(
    'alran/schedule/update',
    ({ id, changes }) => ({ id: text(id, 'id'), changes: checkInput(changes) }),
    async (schedules, { id, changes }) => ({ schedule: await schedules.update(id, changes) }),
  );
  on(
    'alran/schedule/set_enabled',
    ({ id, enabled }) => ({ id: text(id, 'id'), enabled: flag(enabled, 'enabled') }),
    async (schedules, { id, enabled }) => ({ schedule: await schedules.setEnabled(id, enabled) }),
  );
  on(
    'alran/schedule/delete',
    ({ id, force }) => ({ id: text(id, 'id'), force: force === undefined ? false : flag(force, 'force') }),
    (schedules, { id, force }) => ({ deleted: schedules.remove(id, { force }).id }),
  );
  on('alran/schedule/run', ({ id }) => ({ id: text(id, 'id') }), async (schedules, { id }) => ({
    run: await schedules.runNow(id),
  }));
  on(
    'alran/schedule/history',
    ({ id, limit }) => {
      if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) > 0)) {
        throw new ScheduleError('limit must be a whole number above 0.');
      }
      return {
        id: id === undefined ? undefined : text(id, 'id'),
        limit: Math.min(MAX_HISTORY, (limit as number | undefined) ?? 20),
      };
    },
    (schedules, { id, limit }) => ({ runs: schedules.runs(id, limit) }),
  );
  on('alran/schedule/log', ({ runId }) => ({ runId: text(runId, 'runId') }), (schedules, { runId }) => ({
    run: schedules.run(runId),
    log: schedules.log(runId),
  }));
  on('alran/schedule/cancel', ({ runId }) => ({ runId: text(runId, 'runId') }), async (schedules, { runId }) => ({
    run: await schedules.cancel(runId),
  }));
  on(
    'alran/schedule/configure',
    ({ maxParallel }) => ({ maxParallel }),
    (schedules, patch) => ({ settings: schedules.configure(patch) }),
  );
}

function asRequestError(error: unknown): unknown {
  if (!(error instanceof ScheduleError)) return error;
  // The message is meant for the person; it travels with the error.
  return acp.RequestError.invalidParams({ details: error.message, code: error.code }, error.message);
}

function explained<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw asRequestError(error);
  }
}

function record(value: unknown): Params {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw acp.RequestError.invalidParams(undefined, 'Extension params must be an object.');
  return value as Params;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ScheduleError(`${label} must be a non-empty string.`);
  return value.trim();
}

function flag(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new ScheduleError(`${label} must be true or false.`);
  return value;
}
