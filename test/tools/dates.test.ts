import { describe, expect, it } from 'vitest';
import { startOfDay } from '../../src/tools/dates.js';

describe('startOfDay', () => {
  it('finds local midnight in and out of daylight saving time', () => {
    expect(new Date(startOfDay('2026-12-01', 'Europe/London')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(new Date(startOfDay('2026-07-01', 'Europe/London')).toISOString()).toBe(
      '2026-06-30T23:00:00.000Z',
    );
    // The day the clocks go back is 25 hours long.
    expect(
      startOfDay('2026-10-26', 'Europe/London') - startOfDay('2026-10-25', 'Europe/London'),
    ).toBe(25 * 3600_000);
    expect(new Date(startOfDay('2026-03-08', 'America/New_York')).toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );
  });
});
