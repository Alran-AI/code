/**
 * What this program gives the schedule core: how to start itself again, Ultra,
 * and the price of a model. The command line, the TUI, ACP and the web all get
 * their schedule service here.
 */
import * as policy from '@alran/ultra/policy';
import { ScheduleService, type Price, type ScheduleServiceHost, type UltraDriver } from '@alran/schedule';

import { getTuiDataDirPath } from '../runtime/data-dir.js';
import { alranCommandFor, findRun, keeper, priceOf, readRun, startRun, tellRun } from './ultra-runs.js';

export function scheduleService(host: ScheduleServiceHost = {}): ScheduleService {
  return new ScheduleService({
    dataDir: getTuiDataDirPath(),
    alran: alranCommandFor(),
    ...host,
  });
}

export const scheduleUltraDriver: UltraDriver = {
  async start(task) {
    const run = await startRun(task.cwd, {
      goal: task.text,
      ...(task.model ? { worker: task.model } : {}),
      ...(task.budgetUsd !== undefined ? { budget: String(task.budgetUsd) } : {}),
      ...(task.timeLimitMs !== undefined ? { deadline: `${Math.max(1, Math.ceil(task.timeLimitMs / 60_000))}m` } : {}),
      ...(task.network ? { network: true } : {}),
      ...(task.planOnly ? { planOnly: true } : {}),
      // Nobody is there to answer.
      ask: false,
    });
    return run.runId;
  },
  attach(cwd, runId) {
    const run = findRun(cwd, runId);
    return {
      look(from) {
        const view = readRun(run);
        if (!view) return undefined;
        const { events, state, engine, board } = view;
        const { finished } = engine;
        const planned = state.input.planOnly === true && !state.go;
        const { delivered } = state;
        return {
          lines: [
            ...events.slice(from).flatMap(policy.tell),
            ...(finished && from < events.length ? policy.tellEnd(state, events) : []),
          ],
          seen: events.length,
          paused: engine.control === 'paused',
          ...(finished
            ? {
                ended: {
                  ok: finished.status === 'succeeded' || (planned && policy.agreed(state) !== undefined),
                  reason: `${finished.status}: ${finished.reason}`,
                },
              }
            : {}),
          usd: board.usd,
          tokens: engine.spent.tokens,
          ...(delivered && !delivered.error ? { branch: delivered.branch } : {}),
        };
      },
      keep: keeper(run),
      stop: () => tellRun(run, { kind: 'stop' }),
    };
  },
};

/** Dollars per million tokens of a model of your own providers, when the config says. */
export function schedulePrice(model: { providerId: string; modelId: string }): Price | undefined {
  const endpoint = model.providerId.replace(/^custom_provider:/u, '');
  return endpoint === model.providerId ? undefined : priceOf({ endpoint, model: model.modelId });
}
