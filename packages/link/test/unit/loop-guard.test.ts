import { describe, expect, it } from 'vitest';

import { LoopGuard } from '../../src/loop-guard.js';

describe('LoopGuard', () => {
  it('stops after 10 consecutive message-triggered turns', () => {
    const guard = new LoopGuard(10);
    for (let i = 0; i < 9; i += 1) {
      guard.noteMessageTriggeredTurn();
      expect(guard.isStopped()).toBe(false);
    }
    guard.noteMessageTriggeredTurn();
    expect(guard.isStopped()).toBe(true);
    guard.noteMessageTriggeredTurn();
    expect(guard.count).toBe(10);
  });

  it('user input resets the counter and unsticks the guard', () => {
    const guard = new LoopGuard(3);
    guard.noteMessageTriggeredTurn();
    guard.noteMessageTriggeredTurn();
    guard.noteMessageTriggeredTurn();
    expect(guard.isStopped()).toBe(true);
    guard.noteUserInput();
    expect(guard.isStopped()).toBe(false);
    expect(guard.count).toBe(0);
  });

  it('user input in the middle of a run resets the count', () => {
    const guard = new LoopGuard(5);
    guard.noteMessageTriggeredTurn();
    guard.noteMessageTriggeredTurn();
    guard.noteUserInput();
    guard.noteMessageTriggeredTurn();
    expect(guard.isStopped()).toBe(false);
    expect(guard.count).toBe(1);
  });

  it('maxTurns <= 0 disables the guard', () => {
    const guard = new LoopGuard(0);
    for (let i = 0; i < 50; i += 1) guard.noteMessageTriggeredTurn();
    expect(guard.isStopped()).toBe(false);
  });

  it('bounds slow ping-pong: each side counts for itself', () => {
    // Two sessions answer each other slowly, 9 rounds with a small gap of
    // user input on one side only. The un-reset side trips.
    const a = new LoopGuard(10);
    const b = new LoopGuard(10);
    for (let round = 0; round < 10; round += 1) {
      a.noteMessageTriggeredTurn();
      b.noteMessageTriggeredTurn();
      if (round === 4) a.noteUserInput(); // a's user speaks once, b's does not
    }
    expect(a.isStopped()).toBe(false);
    expect(b.isStopped()).toBe(true);
  });
});
