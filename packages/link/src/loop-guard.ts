/**
 * Loop guard.
 *
 * After N consecutive turns triggered by Link messages without any user
 * input, the session stops answering Link messages and tells the user.
 * Any user input resets the counter. Counting per receiver (not per sender
 * pair) also bounds two sessions that answer each other slowly: each side
 * trips its own counter.
 */

export class LoopGuard {
  private turns = 0;
  private stopped = false;

  /** `maxTurns <= 0` disables the guard. */
  constructor(private readonly maxTurns: number = 10) {}

  noteMessageTriggeredTurn(): void {
    if (this.stopped || this.maxTurns <= 0) return;
    this.turns += 1;
    if (this.turns >= this.maxTurns) {
      this.stopped = true;
    }
  }

  noteUserInput(): void {
    this.turns = 0;
    this.stopped = false;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  /** Consecutive message-triggered turns since the last user input. */
  get count(): number {
    return this.turns;
  }
}
