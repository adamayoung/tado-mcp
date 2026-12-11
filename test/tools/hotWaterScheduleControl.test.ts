import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { dhwBody, rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const SCHEDULE_PATH = `/homes/${HOME_ID}/programmer/domesticHotWater/schedule`;
const SCHEDULE = `hops ${SCHEDULE_PATH}`;
const WRITE = `PUT hops ${SCHEDULE_PATH}`;
const STATE = `hops /homes/${HOME_ID}/programmer/domesticHotWater/state`;

const block = (dayType: string, start: string, end: string, power: string) => ({
  dayType,
  start,
  end,
  power,
});

/** Shaped like a recorded tado X answer: flat, days and blocks out of order, ON/OFF only. */
const scheduleBody = {
  schedule: [
    block('MONDAY', '05:00', '10:00', 'ON'),
    block('MONDAY', '00:00', '05:00', 'OFF'),
    block('MONDAY', '10:00', '12:00', 'ON'),
    block('MONDAY', '12:00', '24:00', 'OFF'),
    block('TUESDAY', '00:00', '24:00', 'OFF'),
  ],
};

const BLOCKS = [
  { start: '00:00', end: '06:30', power: 'OFF' },
  { start: '06:30', end: '08:00', power: 'ON' },
  { start: '08:00', end: '24:00', power: 'OFF' },
];

describe('set_hot_water_schedule', () => {
  it('PUTs one day in tado format and returns the previous blocks unmerged', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);

    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'PUT',
        host: 'hops',
        path: SCHEDULE_PATH,
        body: { dayType: 'MONDAY', daySchedule: BLOCKS },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      done: true,
      day: 'MONDAY',
      timeZone: 'Europe/London',
      blocks: BLOCKS,
      previousBlocks: [
        { start: '00:00', end: '05:00', power: 'OFF' },
        { start: '05:00', end: '10:00', power: 'ON' },
        { start: '10:00', end: '12:00', power: 'ON' },
        { start: '12:00', end: '24:00', power: 'OFF' },
      ],
      undo: expect.stringMatching(/previousBlocks/) as unknown,
    });
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { blocks: 3, previousBlocks: 4, tadoCalls: 2 } });
    expectNoSecrets(lines, ['06:30', '05:00', 'MONDAY']);
  });

  it('round-trips previousBlocks as an undo, with the same blocks tado gave', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    const first = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    const { previousBlocks } = first.structuredContent as { previousBlocks: unknown[] };

    await call('set_hot_water_schedule', { day: 'MONDAY', blocks: previousBlocks });
    const undo = tado.state.writes[1]?.body as { daySchedule: unknown[] };
    const expected = scheduleBody.schedule
      .filter((entry) => entry.dayType === 'MONDAY')
      .sort((a, b) => a.start.localeCompare(b.start))
      .map(({ start, end, power }) => ({ start, end, power }));
    expect(undo.daySchedule).toEqual(expected);
  });

  it('uses the cached schedule, then forgets it and the hot water state', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(STATE, dhwBody);
    await call('get_hot_water_schedule');
    await call('get_hot_water_state');
    expect(tado.state.apiCalls).toBe(2);

    const result = await call('set_hot_water_schedule', { day: 'TUESDAY', blocks: BLOCKS });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      previousBlocks: [{ start: '00:00', end: '24:00', power: 'OFF' }],
    });
    expect(tado.state.apiCalls).toBe(3);

    await call('get_hot_water_schedule');
    await call('get_hot_water_state');
    expect(tado.state.apiCalls).toBe(5);
  });

  it('re-reads a schedule cached more than 5 minutes ago, so the undo is current', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    await call('get_hot_water_schedule');
    clock.now += 60 * 60_000;
    tado.state.fixtures.set(SCHEDULE, {
      schedule: [block('TUESDAY', '00:00', '24:00', 'ON')],
    });
    const result = await call('set_hot_water_schedule', { day: 'TUESDAY', blocks: BLOCKS });
    expect(result.structuredContent).toMatchObject({
      previousBlocks: [{ start: '00:00', end: '24:00', power: 'ON' }],
    });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('refuses to write when the current day could not be put back', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, {
      schedule: [
        { dayType: 'MONDAY', start: '00:00', end: '24:00' },
        block('TUESDAY', '00:00', '12:00', 'ON'),
      ],
    });
    for (const day of ['MONDAY', 'TUESDAY', 'WEDNESDAY']) {
      const result = await call('set_hot_water_schedule', { day, blocks: BLOCKS });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/could not be undone/);
    }
    expect(tado.state.writes).toEqual([]);
  });

  it('says when tado does not control hot water, without writing', async () => {
    const { call, tado } = await connect();
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ done: false, available: false });
    expect(tado.state.writes).toEqual([]);
  });

  it.each([
    [
      'a gap',
      [
        { start: '00:00', end: '06:00', power: 'OFF' },
        { start: '07:00', end: '24:00', power: 'ON' },
      ],
      /previous block ends/,
    ],
    [
      'an overlap',
      [
        { start: '00:00', end: '08:00', power: 'OFF' },
        { start: '07:00', end: '24:00', power: 'ON' },
      ],
      /previous block ends/,
    ],
    ['a late start', [{ start: '01:00', end: '24:00', power: 'OFF' }], /start at 00:00/],
    ['an early end', [{ start: '00:00', end: '23:00', power: 'OFF' }], /end at 24:00/],
    [
      'an empty block',
      [
        { start: '00:00', end: '00:00', power: 'OFF' },
        { start: '00:00', end: '24:00', power: 'OFF' },
      ],
      /end after it starts/,
    ],
  ])('refuses %s before calling tado', async (_name, blocks, message) => {
    const { call, tado } = await connect();
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(message);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('refuses out-of-range input before calling tado', async () => {
    const { call, tado } = await connect();
    const cases = [
      { day: 'MONDAY', blocks: [] },
      { day: 'WEEKDAY', blocks: BLOCKS },
      { day: 'MONDAY', blocks: [{ start: '00:00', end: '24:00', power: 'BOOST' }] },
      { day: 'MONDAY', blocks: [{ start: '00:00', end: '24:01', power: 'OFF' }] },
      {
        day: 'MONDAY',
        blocks: Array.from({ length: 21 }, () => ({ start: '00:00', end: '24:00', power: 'OFF' })),
      },
    ];
    for (const args of cases) {
      const result = await call('set_hot_water_schedule', args);
      expect(result.isError).toBe(true);
    }
    expect(tado.state.apiCalls).toBe(0);
  });

  it('explains a 422 and still forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this hot water schedule \(422\)/);
    expect(tado.state.writes).toHaveLength(1);

    await call('get_hot_water_schedule');
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, ['06:30']);
  });

  it('explains a 400 like a 422', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, new Response('{"errors":[]}', { status: 400 }));
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this hot water schedule \(400\)/);
  });

  it('keeps the cached schedule when tado refuses the write for quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, rateLimited());
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    await call('get_hot_water_schedule');
    expect(tado.state.apiCalls).toBe(2);
  });

  it('reports a used-up quota without writing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, rateLimited);
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('reports a 429 on the write as a used-up quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, rateLimited);
    const result = await call('set_hot_water_schedule', { day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
  });

  it('is annotated as a destructive write', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === 'set_hot_water_schedule');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});
