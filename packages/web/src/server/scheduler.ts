/** Goals that start at a set time, as long as the web server runs. */
import { randomUUID } from 'node:crypto';

import type { NewRunBody, Schedule } from '../shared/protocol.js';
import type { MetaStore } from './meta.js';

import { HttpError } from './http.js';
export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(
    private readonly meta: MetaStore,
    private readonly start: (body: NewRunBody) => Promise<{ runId: string }>,
    private readonly changed: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  begin(everyMs = 10_000): void {
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
    void this.tick();
  }

  end(): void {
    clearInterval(this.timer);
  }

  list(): Schedule[] {
    return [...this.meta.value.schedules].sort((a, b) => a.at - b.at);
  }

  add(body: NewRunBody & { at: number }): Schedule {
    if (!Number.isFinite(body.at) || body.at <= this.now()) {
      throw new HttpError(400, 'Choose a time in the future.');
    }
    const schedule: Schedule = {
      id: randomUUID(),
      at: body.at,
      cwd: body.cwd,
      goal: body.goal,
      ...(body.budget ? { budget: body.budget } : {}),
      ...(body.worker ? { worker: body.worker } : {}),
      ...(body.planOnly ? { planOnly: true } : {}),
      state: 'pending',
    };
    this.meta.change((meta) => meta.schedules.push(schedule));
    this.changed();
    return schedule;
  }

  remove(id: string): void {
    this.meta.change((meta) => (meta.schedules = meta.schedules.filter((entry) => entry.id !== id)));
    this.changed();
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const due of this.list()) {
        if (due.state !== 'pending' || due.at > this.now()) continue;
        // Marked first: a crash must not start the same goal twice.
        this.set(due.id, { state: 'started' });
        try {
          const run = await this.start({
            cwd: due.cwd,
            goal: due.goal,
            ...(due.budget ? { budget: due.budget } : {}),
            ...(due.worker ? { worker: due.worker } : {}),
            ...(due.planOnly ? { planOnly: true } : {}),
          });
          this.set(due.id, { state: 'started', runId: run.runId });
        } catch (error) {
          this.set(due.id, {
            state: 'failed',
            error: error instanceof Error ? error.message : String(error),
          });
        }
        this.changed();
      }
    } finally {
      this.busy = false;
    }
  }

  private set(id: string, patch: Partial<Schedule>): void {
    this.meta.change((meta) => {
      meta.schedules = meta.schedules.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
    });
  }
}
