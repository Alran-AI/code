/** One place that turns what a client sends into a valid schedule, for create and edit alike. */
import path from 'node:path';

import {
  checkTimezone,
  formatDuration,
  MIN_INTERVAL_MS,
  normalizeCron,
  parseAt,
  parseDuration,
  systemTimezone,
  wallClock,
} from './time.js';
import type { Schedule, ScheduleInput, Task, When } from './types.js';

/** A mistake of the caller, to be shown as it is. */
export class ScheduleError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'not-found' | 'conflict' = 'invalid',
  ) {
    super(message);
    this.name = 'ScheduleError';
  }
}

export type Definition = Task &
  Pick<Schedule, 'when' | 'timezone' | 'missed' | 'overlap' | 'maxFailures' | 'enabled'>;

const MAX_TEXT = 100_000;
const MAX_TIME_LIMIT_MS = 30 * 24 * 3_600_000;

function fail(message: string): never {
  throw new ScheduleError(message);
}

const KEYS = new Set<keyof ScheduleInput>([
  'name', 'cwd', 'kind', 'text', 'model', 'budgetUsd', 'timeLimit', 'permission', 'planOnly',
  'network', 'at', 'every', 'cron', 'timezone', 'missed', 'overlap', 'maxFailures', 'enabled',
]);

/** Clients are programs: a wrong type or a misspelled field is told, not guessed at. */
export function checkInput(value: unknown): ScheduleInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('A schedule is an object.');
  const input = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(input)) {
    if (!KEYS.has(key as keyof ScheduleInput)) fail(`A schedule has no field "${key}".`);
    if (entry === undefined) continue;
    const type =
      key === 'planOnly' || key === 'network' || key === 'overlap' || key === 'enabled'
        ? typeof entry === 'boolean'
        : key === 'maxFailures'
          ? typeof entry === 'number'
          : key === 'budgetUsd'
            ? entry === null || typeof entry === 'number' || typeof entry === 'string'
            : key === 'model' || key === 'timeLimit'
              ? entry === null || typeof entry === 'string'
              : typeof entry === 'string';
    if (!type) fail(`The field "${key}" has the wrong type.`);
  }
  return input as ScheduleInput;
}

function when(input: ScheduleInput, timezone: string, now: number, current?: Definition): When {
  const given = (['at', 'every', 'cron'] as const).filter((key) => input[key]?.trim());
  if (given.length > 1) fail('Say when with one of: at, every, cron.');
  // An editor that sends the unchanged value back keeps the schedule as it is.
  if (input.at?.trim()) {
    const at = parseAt(input.at, timezone, now);
    const before = current?.when.kind === 'once' ? current.when : undefined;
    if (before && Math.floor(before.at / 60_000) === Math.floor(at / 60_000)) return before;
    if (at <= now) fail('Choose a time in the future.');
    return { kind: 'once', at };
  }
  if (input.every?.trim()) {
    const everyMs = parseDuration(input.every, 'The interval');
    if (everyMs < MIN_INTERVAL_MS) fail('The shortest interval is one minute.');
    if (current?.when.kind === 'interval' && current.when.everyMs === everyMs) return current.when;
    return { kind: 'interval', everyMs, anchor: now };
  }
  if (input.cron?.trim()) return { kind: 'cron', expression: normalizeCron(input.cron) };
  if (!current) fail('Say when it runs: at a time, every so often, or by a cron expression.');
  // A date written without offset keeps its clock time when the time zone changes.
  if (current.when.kind === 'once' && timezone !== current.timezone) {
    const clock = new Date(wallClock(current.when.at, current.timezone)).toISOString().slice(0, 19);
    return { kind: 'once', at: parseAt(clock, timezone, now) };
  }
  return current.when;
}

/** A complete definition from the input, on top of the current one for an edit. */
export function define(value: unknown, now: number, before?: Definition): Definition {
  const input = checkInput(value);
  // What only the other kind of run understands does not survive a change of kind.
  const current: Definition | undefined =
    before && input.kind && input.kind !== before.kind
      ? { ...before, budgetUsd: undefined, planOnly: undefined, network: undefined, permission: 'smart' }
      : before;
  const pick = <K extends keyof ScheduleInput & keyof Definition>(key: K): Definition[K] | undefined =>
    (input[key] === undefined ? current?.[key] : input[key] === null ? undefined : input[key]) as
      | Definition[K]
      | undefined;

  const kind = input.kind ?? current?.kind ?? fail('Say what kind of run it is: ultra or prompt.');
  if (kind !== 'ultra' && kind !== 'prompt') fail('The kind is "ultra" or "prompt".');
  const text = (input.text ?? current?.text ?? '').trim();
  if (!text) fail(kind === 'ultra' ? 'Say what should be true at the end.' : 'The prompt is empty.');
  if (text.length > MAX_TEXT) fail('The text is too long.');
  const cwd = input.cwd ?? current?.cwd ?? '';
  if (!path.isAbsolute(cwd)) fail('The project folder is an absolute path.');
  const name = (input.name ?? current?.name ?? text.split('\n')[0]!).trim().slice(0, 80);
  if (!name) fail('Give the schedule a name.');

  const rawBudget = input.budgetUsd === undefined ? current?.budgetUsd : (input.budgetUsd ?? undefined);
  const budgetUsd =
    rawBudget === undefined || rawBudget === ''
      ? undefined
      : Number(String(rawBudget).trim().replace(/^\$/u, ''));
  if (budgetUsd !== undefined && !(Number.isFinite(budgetUsd) && budgetUsd > 0)) {
    fail('The budget is an amount in dollars above 0, for example 5.');
  }
  const timeLimitMs =
    input.timeLimit === undefined
      ? current?.timeLimitMs
      : input.timeLimit === null || input.timeLimit.trim() === ''
        ? undefined
        : parseDuration(input.timeLimit, 'The time limit');
  if (timeLimitMs !== undefined && timeLimitMs > MAX_TIME_LIMIT_MS) fail('The longest time limit is 30 days.');
  if (timeLimitMs !== undefined && timeLimitMs < 1_000) fail('The shortest time limit is one second.');

  const permission = input.permission ?? current?.permission ?? 'smart';
  if (permission !== 'smart' && permission !== 'full') fail('The permission mode is "smart" or "full".');
  const planOnly = pick('planOnly') === true;
  const network = pick('network') === true;
  if (kind === 'prompt') {
    if (budgetUsd !== undefined) {
      fail('A prompt run cannot be held to a budget. Give it a time limit instead.');
    }
    if (timeLimitMs === undefined) fail('A prompt run needs a time limit, for example 30m.');
    if (planOnly || network) fail('"Plan only" and "network" are choices of Ultra runs.');
  } else {
    if (budgetUsd === undefined && timeLimitMs === undefined) fail('An Ultra run needs a budget or a time limit.');
    if (permission !== 'smart') {
      fail('Ultra runs are isolated by Ultra itself and have no permission mode. Use "network" to give them network access.');
    }
  }

  const timezone = checkTimezone(input.timezone?.trim() || current?.timezone || systemTimezone());
  const due = when(input, timezone, now, current);
  // A single run is wanted even when late; a repeating one comes round again.
  const missed = input.missed ?? current?.missed ?? (due.kind === 'once' ? 'run-once' : 'skip');
  if (missed !== 'skip' && missed !== 'run-once') fail('"missed" is "skip" or "run-once".');
  const maxFailures = input.maxFailures ?? current?.maxFailures ?? 3;
  if (!Number.isInteger(maxFailures) || maxFailures < 1 || maxFailures > 100) {
    fail('The number of failures before pausing is between 1 and 100.');
  }
  const model = pick('model')?.trim();
  return {
    name,
    cwd: path.resolve(cwd),
    kind,
    text,
    ...(model ? { model } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(timeLimitMs !== undefined ? { timeLimitMs } : {}),
    permission,
    ...(planOnly ? { planOnly } : {}),
    ...(network ? { network } : {}),
    when: due,
    timezone,
    missed,
    overlap: input.overlap ?? current?.overlap ?? false,
    maxFailures,
    enabled: input.enabled ?? current?.enabled ?? true,
  };
}

/** The input that would create this schedule again; editors start from it. */
export function toInput(schedule: Schedule): ScheduleInput {
  const { when: due } = schedule;
  return {
    name: schedule.name,
    cwd: schedule.cwd,
    kind: schedule.kind,
    text: schedule.text,
    ...(schedule.model ? { model: schedule.model } : {}),
    ...(schedule.budgetUsd !== undefined ? { budgetUsd: schedule.budgetUsd } : {}),
    ...(schedule.timeLimitMs !== undefined ? { timeLimit: formatDuration(schedule.timeLimitMs) } : {}),
    permission: schedule.permission,
    ...(schedule.planOnly ? { planOnly: true } : {}),
    ...(schedule.network ? { network: true } : {}),
    ...(due.kind === 'once'
      ? { at: new Date(wallClock(due.at, schedule.timezone)).toISOString().slice(0, 16).replace('T', ' ') }
      : due.kind === 'cron'
        ? { cron: due.expression }
        : { every: formatDuration(due.everyMs) }),
    timezone: schedule.timezone,
    missed: schedule.missed,
    overlap: schedule.overlap,
    maxFailures: schedule.maxFailures,
    enabled: schedule.enabled,
  };
}
