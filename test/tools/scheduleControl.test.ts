import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const SCHEDULE_PATH = `/homes/${HOME_ID}/rooms/1/schedule`;
const SCHEDULE = `hops ${SCHEDULE_PATH}`;
const WRITE = `POST hops ${SCHEDULE_PATH}`;
const ROOMS = `hops /homes/${HOME_ID}/rooms`;

const scheduleBody = {
  room: { id: 1, name: 'Living Room' },
  otherRooms: [],
  schedule: [
    {
      dayType: 'MONDAY',
      start: '07:00',
      end: '24:00',
      setting: { power: 'ON', temperature: { value: 20.5 } },
    },
    {
      dayType: 'MONDAY',
      start: '00:00',
      end: '07:00',
      setting: { power: 'OFF', temperature: null },
    },
    {
      dayType: 'TUESDAY',
      start: '00:00',
      end: '24:00',
      setting: { power: 'ON', temperature: { value: 18 } },
    },
  ],
};

const BLOCKS = [
  { start: '00:00', end: '06:30', power: 'OFF' },
  { start: '06:30', end: '22:00', power: 'ON', temperatureCelsius: 19.5 },
  { start: '22:00', end: '24:00', power: 'ON', temperatureCelsius: 16 },
];

const TEMPERATURES = ['19.5', '20.5', 'Living Room'];

describe('set_schedule', () => {
  it('writes one day in tado format and returns the previous blocks', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);

    const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'POST',
        host: 'hops',
        path: SCHEDULE_PATH,
        body: {
          dayType: 'MONDAY',
          daySchedule: [
            {
              dayType: 'MONDAY',
              start: '00:00',
              end: '06:30',
              setting: { power: 'OFF', temperature: null },
            },
            {
              dayType: 'MONDAY',
              start: '06:30',
              end: '22:00',
              setting: { power: 'ON', temperature: { value: 19.5 } },
            },
            {
              dayType: 'MONDAY',
              start: '22:00',
              end: '24:00',
              setting: { power: 'ON', temperature: { value: 16 } },
            },
          ],
        },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      day: 'MONDAY',
      blocks: BLOCKS,
      previousBlocks: [
        { start: '00:00', end: '07:00', power: 'OFF' },
        { start: '07:00', end: '24:00', power: 'ON', temperatureCelsius: 20.5 },
      ],
    });
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { blocks: 3, previousBlocks: 2, tadoCalls: 2 } });
    expectNoSecrets(lines, TEMPERATURES);
  });

  it('round-trips previousBlocks as an undo, with the same body tado gave', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    const first = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
    const { previousBlocks } = first.structuredContent as { previousBlocks: unknown[] };

    await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: previousBlocks });
    const undo = tado.state.writes[1]?.body as { daySchedule: unknown[] };
    const expected = scheduleBody.schedule
      .filter((block) => block.dayType === 'MONDAY')
      .sort((a, b) => a.start.localeCompare(b.start));
    expect(undo.daySchedule).toEqual(expected);
  });

  it('uses the cached schedule, then forgets it and room state after the write', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(ROOMS, []);
    await call('get_schedule', { roomId: 1 });
    await call('get_room_state');
    expect(tado.state.apiCalls).toBe(2);

    const result = await call('set_schedule', { roomId: 1, day: 'TUESDAY', blocks: BLOCKS });
    expect(result.isError).toBeFalsy();
    expect(tado.state.apiCalls).toBe(3);

    await call('get_schedule', { roomId: 1 });
    await call('get_room_state');
    expect(tado.state.apiCalls).toBe(5);
  });

  it('re-reads a schedule cached more than 5 minutes ago, so the undo is current', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    await call('get_schedule', { roomId: 1 });
    // Someone edits Tuesday in the tado app an hour later.
    clock.now += 60 * 60_000;
    const edited = {
      ...scheduleBody,
      schedule: [
        ...scheduleBody.schedule.slice(0, 2),
        {
          dayType: 'TUESDAY',
          start: '00:00',
          end: '24:00',
          setting: { power: 'ON', temperature: { value: 17 } },
        },
      ],
    };
    tado.state.fixtures.set(SCHEDULE, edited);
    const result = await call('set_schedule', { roomId: 1, day: 'TUESDAY', blocks: BLOCKS });
    expect(result.structuredContent).toMatchObject({
      previousBlocks: [{ start: '00:00', end: '24:00', power: 'ON', temperatureCelsius: 17 }],
    });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('refuses to write when the current day could not be put back', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, {
      schedule: [
        { dayType: 'MONDAY', start: '00:00', end: '24:00', setting: { power: 'ON' } },
        { dayType: 'TUESDAY', start: '00:00', end: '24:00', setting: null },
      ],
    });
    for (const day of ['MONDAY', 'TUESDAY', 'WEDNESDAY']) {
      const result = await call('set_schedule', { roomId: 1, day, blocks: BLOCKS });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/could not be undone/);
    }
    expect(tado.state.writes).toEqual([]);
  });

  it.each([
    [
      'a gap',
      [
        { start: '00:00', end: '06:00', power: 'OFF' },
        { start: '07:00', end: '24:00', power: 'OFF' },
      ],
      /previous block ends/,
    ],
    [
      'an overlap',
      [
        { start: '00:00', end: '08:00', power: 'OFF' },
        { start: '07:00', end: '24:00', power: 'OFF' },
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
    [
      'ON without a temperature',
      [{ start: '00:00', end: '24:00', power: 'ON' }],
      /needs temperatureCelsius/,
    ],
    [
      'OFF with a temperature',
      [{ start: '00:00', end: '24:00', power: 'OFF', temperatureCelsius: 18 }],
      /leave out/,
    ],
    [
      '0.05 steps',
      [{ start: '00:00', end: '24:00', power: 'ON', temperatureCelsius: 18.05 }],
      /0\.1/,
    ],
  ])('refuses %s before calling tado', async (_name, blocks, message) => {
    const { call, tado } = await connect();
    const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(message);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('refuses out-of-range input before calling tado', async () => {
    const { call, tado } = await connect();
    const cases = [
      { roomId: 1, day: 'MONDAY', blocks: [] },
      { roomId: 1, day: 'WEEKDAY', blocks: BLOCKS },
      {
        roomId: 1,
        day: 'MONDAY',
        blocks: [{ start: '00:00', end: '24:00', power: 'ON', temperatureCelsius: 31 }],
      },
      { roomId: 1, day: 'MONDAY', blocks: [{ start: '00:00', end: '24:01', power: 'OFF' }] },
      {
        roomId: 1,
        day: 'MONDAY',
        blocks: Array.from({ length: 21 }, () => ({ start: '00:00', end: '24:00', power: 'OFF' })),
      },
    ];
    for (const args of cases) {
      const result = await call('set_schedule', args);
      expect(result.isError).toBe(true);
    }
    expect(tado.state.apiCalls).toBe(0);
  });

  it('explains a 422 and still forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this schedule \(422\)/);
    expect(tado.state.writes).toHaveLength(1);

    await call('get_schedule', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, TEMPERATURES);
  });

  it('maps a missing room to not_found without writing', async () => {
    const { call, tado } = await connect();
    const result = await call('set_schedule', { roomId: 7, day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/no such home, room or device/);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('reports a used-up quota without writing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, rateLimited);
    const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('reports a 429 on the write as a used-up quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(WRITE, rateLimited);
    const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
  });

  it('keeps cached data when the quota refuses the write, so reads still answer', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(SCHEDULE, scheduleBody);
    tado.state.fixtures.set(ROOMS, []);
    await call('get_schedule', { roomId: 1 });
    await call('get_room_state');
    tado.state.fixtures.set(WRITE, rateLimited);
    // The first write gets tado's 429; the second is refused here, before any call.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await call('set_schedule', { roomId: 1, day: 'MONDAY', blocks: BLOCKS });
      expect(result.isError).toBe(true);
      expect(tado.state.apiCalls).toBe(3);
    }

    const schedule = await call('get_schedule', { roomId: 1 });
    expect(schedule.isError).toBeFalsy();
    // Past its lifetime, room state is still served, marked stale.
    clock.now += 16 * 60_000;
    const rooms = await call('get_room_state');
    expect(rooms.isError).toBeFalsy();
    expect(rooms.structuredContent).toMatchObject({ stale: true });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('is annotated as a destructive write', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === 'set_schedule');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});
