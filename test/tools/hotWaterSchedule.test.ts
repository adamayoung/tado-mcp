import { describe, expect, it } from 'vitest';
import { minutes, summariseDay } from '../../src/tools/hotWaterSchedule.js';
import { HOME_ID } from '../fakeTado.js';
import { forbidden, rateLimited } from './fixtures.js';
import { connect, expectNoSecrets } from './harness.js';

const DHW_SCHEDULE = `hops /homes/${HOME_ID}/programmer/domesticHotWater/schedule`;

/** Shaped like a recorded tado X answer: a flat list, days out of order, ON/OFF only. */
const block = (dayType: string, start: string, end: string, power: string) => ({
  dayType,
  start,
  end,
  power,
});
const scheduleBody = {
  schedule: [
    block('WEDNESDAY', '00:00', '05:00', 'OFF'),
    block('WEDNESDAY', '05:00', '07:00', 'ON'),
    block('WEDNESDAY', '07:00', '17:00', 'OFF'),
    block('WEDNESDAY', '17:00', '19:30', 'ON'),
    block('WEDNESDAY', '19:30', '24:00', 'OFF'),
    block('MONDAY', '05:00', '10:00', 'ON'),
    block('MONDAY', '00:00', '05:00', 'OFF'),
    block('MONDAY', '10:00', '12:00', 'ON'),
    block('MONDAY', '12:00', '24:00', 'OFF'),
  ],
};

describe('get_hot_water_schedule', () => {
  it('reports each day in order with on periods and totals, cached', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(DHW_SCHEDULE, scheduleBody);
    const result = await call('get_hot_water_schedule');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      available: true,
      timeZone: 'Europe/London',
      days: [
        {
          day: 'MONDAY',
          blocks: [
            { start: '00:00', end: '05:00', power: 'OFF' },
            { start: '05:00', end: '12:00', power: 'ON' },
            { start: '12:00', end: '24:00', power: 'OFF' },
          ],
          onPeriods: [{ start: '05:00', end: '12:00' }],
          timesOn: 1,
          onMinutes: 420,
        },
        {
          day: 'WEDNESDAY',
          onPeriods: [
            { start: '05:00', end: '07:00' },
            { start: '17:00', end: '19:30' },
          ],
          timesOn: 2,
          onMinutes: 270,
        },
      ],
      week: { timesOn: 3, onHours: 11.5 },
    });
    await call('get_hot_water_schedule');
    expect(tado.state.apiCalls).toBe(1);
    expectNoSecrets(lines, ['05:00', 'WEDNESDAY']);
  });

  it('says when tado does not control hot water, and remembers it', async () => {
    const { call, tado } = await connect();
    const result = await call('get_hot_water_schedule');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ available: false });
    await call('get_hot_water_schedule');
    expect(tado.state.apiCalls).toBe(1);
  });

  it('maps tado errors and unexpected answers to tool errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW_SCHEDULE, forbidden);
    expect(JSON.stringify((await call('get_hot_water_schedule')).content)).toMatch(/refused/);
    tado.state.fixtures.set(DHW_SCHEDULE, rateLimited);
    expect(JSON.stringify((await call('get_hot_water_schedule')).content)).toMatch(/quota/);
  });

  it('rejects an answer that is not a schedule', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW_SCHEDULE, { schedule: 'nope' });
    const result = await call('get_hot_water_schedule');
    expect(result.isError).toBe(true);
  });
});

describe('hot water schedule helpers', () => {
  it('reads HH:MM up to 24:00', () => {
    expect(minutes('00:00')).toBe(0);
    expect(minutes('24:00')).toBe(1440);
    expect(minutes('7:30')).toBe(450);
    expect(minutes('25:00')).toBeNull();
    expect(minutes('noon')).toBeNull();
  });

  it('does not merge blocks with a gap, and skips times it cannot read', () => {
    const day = summariseDay([
      { start: '06:00', end: '07:00', power: 'ON' },
      { start: '08:00', end: '09:00', power: 'ON' },
      { start: '20:00', end: 'late', power: 'ON' },
    ]);
    expect(day.timesOn).toBe(3);
    expect(day.onMinutes).toBe(120);
  });
});
