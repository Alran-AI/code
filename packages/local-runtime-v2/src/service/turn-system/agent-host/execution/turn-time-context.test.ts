import { describe, expect, it } from 'vitest';

import { createTurnTimeContext } from './turn-time-context.js';

describe('createTurnTimeContext', () => {
  it('renders UTC and local time in a compact deterministic turn context', () => {
    expect(
      createTurnTimeContext(
        new Date('2026-12-07T14:29:00.000Z'),
        'Europe/Berlin',
      ),
    ).toBe(
      '[Runtime clock: 2026-12-07T14:29:00.000Z UTC; Europe/Berlin: 2026-12-07 15:29:00.]',
    );
  });

  it('does not depend on wall-clock state when a timestamp is supplied', () => {
    const timestamp = new Date('2026-12-07T14:29:00.000Z');
    expect(createTurnTimeContext(timestamp, 'UTC')).toBe(
      createTurnTimeContext(timestamp, 'UTC'),
    );
  });
});
