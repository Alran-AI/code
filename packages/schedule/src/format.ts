/** The same words for the command line and the TUI. */
import { formatDuration, formatTime } from './time.js';
import type { DaemonStatus, RunRecord, ScheduleView } from './types.js';

/** "running", "on", "paused", or "done" for a one-time schedule that had its turn. */
export function stateOf(schedule: ScheduleView): 'running' | 'on' | 'paused' | 'done' {
  if (schedule.activeRuns > 0) return 'running';
  if (schedule.when.kind === 'once' && schedule.nextAt === null) return 'done';
  return schedule.enabled ? 'on' : 'paused';
}

export const nextText = (schedule: ScheduleView): string =>
  schedule.nextAt === null ? '-' : formatTime(schedule.nextAt, schedule.timezone);

export function money(usd: number | undefined): string {
  if (usd === undefined) return '-';
  return `$${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

/** Where the result of a run is. */
export function resultOf(run: RunRecord): string {
  if (run.branch) return `branch ${run.branch}`;
  if (run.ultraRunId) return `Ultra run ${run.ultraRunId}`;
  if (run.sessionId) return `session ${run.sessionId}`;
  return '-';
}

/** `2026-12-27 03:00 - 03:12`; the end repeats the date only when it is another day. */
function span(run: RunRecord, timezone: string): string {
  const start = formatTime(run.startedAt ?? run.createdAt, timezone);
  if (run.endedAt === undefined) return start;
  const end = formatTime(run.endedAt, timezone);
  return `${start} - ${end.startsWith(start.slice(0, 10)) ? end.slice(11) : end}`;
}

export function runLine(run: RunRecord, timezone = 'UTC'): string {
  const took =
    run.startedAt && run.endedAt ? formatDuration(Math.max(0, Math.round((run.endedAt - run.startedAt) / 1000)) * 1000) : '-';
  return [
    run.id,
    run.status.padEnd(9),
    span(run, timezone),
    took.padStart(6),
    money(run.costUsd).padStart(7),
    resultOf(run),
    ...(run.error ? [`(${run.error.split('\n')[0]!.slice(0, 120)})`] : []),
  ].join('  ');
}

export function scheduleLine(schedule: ScheduleView): string {
  const last = schedule.lastRun ? `  last ${schedule.lastRun.status}` : '';
  return `${schedule.id}  ${stateOf(schedule).padEnd(7)}  ${schedule.name}  ·  ${schedule.whenText}  ·  next ${nextText(schedule)}${last}`;
}

export function scheduleDetails(schedule: ScheduleView): string[] {
  const ultra = schedule.kind === 'ultra';
  const rows: [string, string | undefined][] = [
    ['Name', schedule.name],
    ['Id', schedule.id],
    ['State', stateOf(schedule)],
    ['Note', schedule.pausedReason],
    ['When', schedule.whenText],
    ['Next', schedule.nextAt === null ? '-' : `${formatTime(schedule.nextAt, schedule.timezone)} (${schedule.timezone})`],
    ['Folder', schedule.cwd],
    [ultra ? 'Goal' : 'Prompt', schedule.text],
    ['Kind', ultra ? 'Ultra run' : 'headless prompt (alran exec)'],
    ['Model', schedule.model ?? 'the default model'],
    ['Budget', schedule.budgetUsd !== undefined ? money(schedule.budgetUsd) : ultra ? '$5.00 (the default of Ultra)' : undefined],
    ['Time limit', schedule.timeLimitMs === undefined ? undefined : formatDuration(schedule.timeLimitMs)],
    ['Permission', ultra ? "Ultra's own isolation" : schedule.permission],
    ['Plan only', schedule.planOnly ? 'yes' : undefined],
    ['Network', schedule.network ? 'yes' : undefined],
    ['If missed', schedule.missed === 'skip' ? 'skip' : 'run once'],
    ['Overlap', schedule.overlap ? 'allowed' : 'no'],
    ['Pauses after', `${schedule.maxFailures} failures in a row (now ${schedule.failures})`],
  ];
  return rows.filter(([, value]) => value !== undefined).map(([label, value]) => `${label.padEnd(13)}${value}`);
}

export function daemonLine(daemon: DaemonStatus): string {
  return daemon.running
    ? `The scheduler runs (process ${daemon.pid}).`
    : 'The scheduler is not running, so nothing starts by itself. Start it with: alran schedule daemon start';
}
