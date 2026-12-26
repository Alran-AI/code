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
