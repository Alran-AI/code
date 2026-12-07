/** Builds compact per-turn clock context without changing the cacheable system prompt. */
export function createTurnTimeContext(
  now: Date = new Date(),
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
): string {
  const localTime = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return `[Runtime clock: ${now.toISOString()} UTC; ${timeZone}: ${localTime}.]`;
}
