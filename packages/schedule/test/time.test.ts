/** Durations, dates and due times, with the two nights a year on which clocks jump. */
import { describe, expect, it } from 'vitest';

import { ScheduleError } from '../src/errors.js';
import { formatDuration, formatTime, nextCron, nextDue, normalizeCron, parseAt, parseDuration } from '../src/time.js';

const BERLIN = 'Europe/Berlin';
const utc = (text: string): number => Date.parse(text);

/** The next `count` due times of an expression, as the Berlin clock shows them. */
function occurrences(expression: string, from: string, count: number): string[] {
  let after = utc(from);
  return Array.from({ length: count }, () => {
    after = nextCron(expression, BERLIN, after)!;
    return `${new Date(after).toISOString().slice(5, 16)}Z ${formatTime(after, BERLIN).slice(11)}`;
  });
}

describe('durations', () => {
  it('reads and writes them', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('1.5h')).toBe(5_400_000);
    expect(parseDuration('2d')).toBe(172_800_000);
    expect(formatDuration(5_400_000)).toBe('1h30m');
    for (const wrong of ['', '5', 'm', '1h x', '-1h', '0m']) expect(() => parseDuration(wrong)).toThrow(/written as/u);
  });
});

describe('dates', () => {
  it('reads a wall time in the zone, a time with offset, and a time from now', () => {
    expect(parseAt('2027-01-15 09:00', BERLIN, 0)).toBe(utc('2027-01-15T08:00:00Z'));
    expect(parseAt('2027-07-15T09:00', BERLIN, 0)).toBe(utc('2027-07-15T07:00:00Z'));
    expect(parseAt('2027-07-15T09:00:00+05:30', BERLIN, 0)).toBe(utc('2027-07-15T03:30:00Z'));
    expect(parseAt('+2h', BERLIN, 1_000)).toBe(7_201_000);
    expect(() => parseAt('2027-02-30 09:00', BERLIN, 0)).toThrow(/no date/u);
    expect(() => parseAt('tomorrow', BERLIN, 0)).toThrow(/written as/u);
  });

  it('moves a time the clock skips past the jump, and takes a repeated time the first time', () => {
    // 28 March 2027: 02:00 becomes 03:00. 31 October 2027: 03:00 becomes 02:00.
    expect(parseAt('2027-03-28 02:30', BERLIN, 0)).toBe(utc('2027-03-28T01:30:00Z'));
    expect(parseAt('2027-10-31 02:30', BERLIN, 0)).toBe(utc('2027-10-31T00:30:00Z'));
  });
});

describe('cron', () => {
  it('keeps the clock time across both jumps: once a day, never twice, never not at all', () => {
    expect(occurrences('30 2 * * *', '2027-03-26T12:00:00Z', 3)).toEqual(['03-27T01:30Z 02:30', '03-28T01:30Z 03:30', '03-29T00:30Z 02:30']);
    expect(occurrences('30 2 * * *', '2027-10-29T12:00:00Z', 3)).toEqual(['10-30T00:30Z 02:30', '10-31T00:30Z 02:30', '11-01T01:30Z 02:30']);
  });

  it('does not fire a second time when asked again between the two 02:30 of autumn', () => {
    expect(nextCron('30 2 * * *', BERLIN, utc('2027-10-31T00:30:00Z'))).toBe(utc('2027-11-01T01:30:00Z'));
    expect(nextCron('30 2 * * *', BERLIN, utc('2027-10-31T01:10:00Z'))).toBe(utc('2027-11-01T01:30:00Z'));
  });

  it('keeps an expression with every hour going by real time', () => {
    expect(occurrences('*/20 * * * *', '2027-10-31T00:20:00Z', 5)).toEqual([
      '10-31T00:40Z 02:40', '10-31T01:00Z 02:00', '10-31T01:20Z 02:20', '10-31T01:40Z 02:40', '10-31T02:00Z 03:00',
    ]);
    expect(occurrences('30 * * * *', '2027-03-27T23:50:00Z', 3)).toEqual(['03-28T00:30Z 01:30', '03-28T01:30Z 03:30', '03-28T02:30Z 04:30']);
  });

  it('fires the skipped minutes of spring once, after the jump', () => {
    expect(occurrences('0,30 2 * * *', '2027-03-27T12:00:00Z', 3)).toEqual(['03-28T01:00Z 03:00', '03-28T01:30Z 03:30', '03-29T00:00Z 02:00']);
  });

  it('knows names, ranges, macros and both kinds of day', () => {
    expect(new Date(nextCron('0 9 * * mon-fri', 'UTC', utc('2027-01-01T10:00:00Z'))!).toISOString()).toBe('2027-01-04T09:00:00.000Z');
    expect(normalizeCron('@daily')).toBe('0 0 * * *');
    // Day of month or day of week, as cron has always done it.
    expect(new Date(nextCron('0 0 13 * fri', 'UTC', utc('2027-01-01T00:00:00Z'))!).toISOString()).toBe('2027-01-08T00:00:00.000Z');
  });

  it('says so as a mistake of the caller, not as a failure of the program', () => {
    for (const wrong of [() => normalizeCron('not a cron'), () => parseDuration('soon'), () => parseAt('x', 'UTC', 0), () => parseAt('2027-01-01 00:00', 'Mars/Olympus', 0)]) {
      expect(wrong).toThrow(ScheduleError);
    }
  });

  it('refuses what it cannot run', () => {
    for (const wrong of ['* * * *', '* * * * * *', '61 * * * *', 'a b c d e', '0 0 30 2 *']) {
      expect(() => normalizeCron(wrong), wrong).toThrow(/cron/iu);
    }
    expect(() => nextCron('* * * * *', 'Mars/Olympus', 0)).toThrow(/not a time zone/u);
  });
});

describe('next due time', () => {
  it('counts intervals from their anchor, whatever the clock does', () => {
    const when = { kind: 'interval', everyMs: 3_600_000, anchor: utc('2027-10-30T23:30:00Z') } as const;
    expect(nextDue(when, BERLIN, when.anchor - 1)).toBe(when.anchor);
    expect(nextDue(when, BERLIN, when.anchor)).toBe(utc('2027-10-31T00:30:00Z'));
    expect(nextDue(when, BERLIN, utc('2027-10-31T02:45:00Z'))).toBe(utc('2027-10-31T03:30:00Z'));
  });

  it('has none after a one-time moment', () => {
    expect(nextDue({ kind: 'once', at: 500 }, 'UTC', 499)).toBe(500);
    expect(nextDue({ kind: 'once', at: 500 }, 'UTC', 500)).toBeNull();
  });
});
