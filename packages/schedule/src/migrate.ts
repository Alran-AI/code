/**
 * Before this package, `alran web` kept one-time Ultra schedules in its own
 * meta.json. They move here once, when the web server starts: it is the only
 * process that writes that file.
 */
import { createHash } from 'node:crypto';

import { define } from './input.js';
import type { ScheduleService } from './service.js';
import type { Schedule } from './types.js';

export interface LegacyWebSchedule {
  readonly id: string;
  readonly at: number;
  readonly cwd: string;
  readonly goal: string;
  readonly budget?: string;
  readonly worker?: string;
  readonly planOnly?: boolean;
  readonly state: 'pending' | 'started' | 'failed';
  readonly runId?: string;
  readonly error?: string;
}

/** The ids of the entries that are safe here now and can be removed there. */
export function importWebSchedules(service: ScheduleService, entries: readonly LegacyWebSchedule[]): string[] {
  const moved: string[] = [];
  for (const entry of entries) {
    try {
      // The same entry gets the same id, so a second try adds nothing.
      const id = `s${createHash('sha256').update(`web:${entry.id}`).digest('hex').slice(0, 8)}`;
      const definition = define(
        {
          kind: 'ultra',
          cwd: entry.cwd,
          text: entry.goal,
          budgetUsd: entry.budget?.trim() || 5,
          ...(entry.worker ? { model: entry.worker } : {}),
          ...(entry.planOnly ? { planOnly: true } : {}),
          at: new Date(entry.at).toISOString(),
          missed: 'run-once',
          enabled: entry.state === 'pending',
        },
        // Defined as of just before its time, so that an overdue one is accepted.
        Math.min(Date.now(), entry.at - 1),
      );
      const note =
        entry.state === 'started'
          ? `Started by alran web before this version${entry.runId ? ` as Ultra run ${entry.runId}` : ''}.`
          : entry.state === 'failed'
            ? `Did not start: ${entry.error ?? 'unknown reason'}`
            : undefined;
      service.store.change((state) => {
        if (state.schedules.some((existing) => existing.id === id)) return;
        const schedule: Schedule = {
          ...definition,
          when: { kind: 'once', at: entry.at },
          id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          nextAt: entry.state === 'pending' ? entry.at : null,
          failures: 0,
          ...(note ? { pausedReason: note } : {}),
        };
        state.schedules.push(schedule);
      });
      moved.push(entry.id);
    } catch (error) {
      // It stays where it was; nothing is lost.
      process.stderr.write(`schedule ${entry.id} of alran web could not be moved: ${(error as Error).message}\n`);
    }
  }
  return moved;
}
