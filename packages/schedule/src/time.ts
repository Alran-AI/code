/**
 * Time zones, durations and due times.
 *
 * Daylight saving, for dates and cron expressions:
 * - A time the clock skips (spring) runs after the jump, shifted by what was skipped.
 *   A cron expression with `*` hours simply goes on.
 * - A time the clock shows twice (autumn) runs once, the first time. A cron
 *   expression with `*` hours runs through both, because real hours pass.
 * Intervals count real time and ignore all of this.
 */
import { Cron } from 'croner';

import { ScheduleError } from './errors.js';
import type { When } from './types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const MIN_INTERVAL_MS = MINUTE;

// croner only counts calendar days here, without any time zone. `timezone: 'UTC'`
// would not do: it lets the daylight saving of this machine shift the result.
const CALENDAR = { utcOffset: 0, paused: true } as const;

const UNITS: Record<string, number> = { s: 1_000, m: MINUTE, h: HOUR, d: DAY };

/** `90s`, `30m`, `1.5h`, `2d`, or several of them: `1h30m`. */
export function parseDuration(text: string, what = 'The duration'): number {
  const clean = text.trim().toLowerCase();
  let total = 0;
  const rest = clean.replaceAll(/(\d+(?:\.\d+)?)\s*([smhd])\s*/gu, (_, amount: string, unit: string) => {
    total += Number(amount) * UNITS[unit]!;
    return '';
  });
  if (rest !== '' || total <= 0 || !Number.isFinite(total)) {
    throw new ScheduleError(`${what} is written as 30m, 2h, 1h30m or 1d, not "${text}".`);
  }
  return Math.round(total);
}

export function formatDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`;
  const parts: string[] = [];
  let left = Math.round(ms / 1000) * 1000;
  for (const [unit, size] of [['d', DAY], ['h', HOUR], ['m', MINUTE], ['s', 1000]] as const) {
    const amount = Math.floor(left / size);
    if (amount > 0) parts.push(`${amount}${unit}`);
    left -= amount * size;
  }
  return parts.join('');
}

export const systemTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let found = formatters.get(timezone);
  if (!found) {
    try {
      found = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      throw new ScheduleError(`"${timezone}" is not a time zone. Use an IANA name such as Europe/Berlin or UTC.`);
    }
    formatters.set(timezone, found);
  }
  return found;
}

export function checkTimezone(timezone: string): string {
  formatter(timezone);
  return timezone;
}

/** What a clock in the time zone shows at this instant, written as if it were UTC. */
export function wallClock(instant: number, timezone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of formatter(timezone).formatToParts(instant)) parts[type] = Number(value);
  const millis = ((instant % 1000) + 1000) % 1000;
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) + millis;
}

/** The instants at which the clock shows this time: none, one, or two; and the shifted one for none. */
export function instantsOf(wall: number, timezone: string): { at: number[]; shifted: number } {
  const before = wallClock(wall - DAY, timezone) - (wall - DAY);
  const after = wallClock(wall + DAY, timezone) - (wall + DAY);
  const at = [...new Set([wall - before, wall - after])]
    .filter((instant) => wallClock(instant, timezone) === wall)
    .sort((a, b) => a - b);
  return { at, shifted: wall - before };
}

const MACROS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

/** The expression with five fields, or an error that says what is wrong with it. */
export function normalizeCron(expression: string): string {
  const text = expression.trim().replaceAll(/\s+/gu, ' ');
  const fields = MACROS[text.toLowerCase()] ?? text;
  if (fields.split(' ').length !== 5) {
    throw new ScheduleError(
      `A cron expression has five fields (minute hour day month weekday), for example "0 3 * * 1-5", not "${expression}".`,
    );
  }
  try {
    if (!new Cron(fields, CALENDAR).nextRun(new Date(0))) {
      throw new ScheduleError('it never occurs');
    }
  } catch (error) {
    throw new ScheduleError(`The cron expression "${expression}" cannot be used: ${(error as Error).message}`);
  }
  return fields;
}

/** The first due time of a cron expression after this instant. */
export function nextCron(expression: string, timezone: string, after: number): number | null {
  const calendar = new Cron(normalizeCron(expression), CALENDAR);
  const everyHour = normalizeCron(expression).split(' ')[1]!.startsWith('*');
  // Calendar times are walked from a little before, because clocks can go back.
  let cursor = wallClock(after, timezone) - 3 * HOUR;
  let best: number | undefined;
  for (let steps = 0; steps < 100_000; steps += 1) {
    const match = calendar.nextRun(new Date(cursor));
    if (!match) break;
    cursor = match.getTime();
    // Nothing later in the calendar can be earlier in real time than what was found.
    if (best !== undefined && cursor > wallClock(best, timezone) + 3 * HOUR) break;
    const { at, shifted } = instantsOf(cursor, timezone);
    const instants = at.length === 0 ? (everyHour ? [] : [shifted]) : everyHour ? at : at.slice(0, 1);
    for (const instant of instants) {
      if (instant > after && (best === undefined || instant < best)) best = instant;
    }
  }
  return best ?? null;
}

/** The first due time strictly after `after`, or `null` when there is none. */
export function nextDue(when: When, timezone: string, after: number): number | null {
  if (when.kind === 'once') return when.at > after ? when.at : null;
  if (when.kind === 'cron') return nextCron(when.expression, timezone, after);
  if (after < when.anchor) return when.anchor;
  return when.anchor + (Math.floor((after - when.anchor) / when.everyMs) + 1) * when.everyMs;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/u;

/** `2026-12-27 09:00` in the time zone, a time with `Z` or an offset, or `+2h` from now. */
export function parseAt(text: string, timezone: string, now: number): number {
  const clean = text.trim();
  if (clean.startsWith('+')) return now + parseDuration(clean.slice(1), 'The time from now');
  const local = DATE.exec(clean);
  if (local) {
    const [year, month, day, hour, minute, second = 0] = local.slice(1).map((part) => Number(part ?? 0));
    const wall = Date.UTC(year!, month! - 1, day, hour, minute, second);
    const check = new Date(wall);
    if (check.getUTCMonth() !== month! - 1 || check.getUTCDate() !== day || hour! > 23 || minute! > 59) {
      throw new ScheduleError(`There is no date "${text}".`);
    }
    const { at, shifted } = instantsOf(wall, checkTimezone(timezone));
    return at[0] ?? shifted;
  }
  const instant = /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(clean) ? Date.parse(clean) : Number.NaN;
  if (!Number.isFinite(instant)) {
    throw new ScheduleError(`A time is written as "2026-12-27 09:00", as an ISO time with offset, or as +2h, not "${text}".`);
  }
  return instant;
}

/** `2026-12-27 09:00` as the clock in the time zone shows it. */
export function formatTime(instant: number, timezone: string): string {
  return new Date(wallClock(instant, timezone)).toISOString().slice(0, 16).replace('T', ' ');
}

export function describeWhen(when: When, timezone: string): string {
  if (when.kind === 'once') return `once on ${formatTime(when.at, timezone)} (${timezone})`;
  if (when.kind === 'cron') return `cron ${when.expression} (${timezone})`;
  return `every ${formatDuration(when.everyMs)}`;
}
