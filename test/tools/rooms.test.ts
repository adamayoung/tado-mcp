import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const ROOMS_AND_DEVICES = {
  rooms: [
    {
      roomId: 1,
      roomName: 'Living Room',
      deviceManualControlTermination: { type: 'TIMER', durationInSeconds: 3600 },
      devices: [
        {
          serialNumber: 'VA0000000001',
          type: 'VA04',
          firmwareVersion: '245.1',
          connection: { state: 'CONNECTED' },
          batteryState: 'NORMAL',
          temperatureAsMeasured: 20.12,
          temperatureOffset: 0,
          childLockEnabled: false,
          mountingState: 'CALIBRATED',
        },
      ],
    },
    {
      roomId: 2,
      roomName: 'Bedroom',
      deviceManualControlTermination: { type: 'NEXT_TIME_BLOCK', durationInSeconds: null },
      devices: [
        {
          serialNumber: 'VA0000000002',
          type: 'VA04',
          connection: { state: 'DISCONNECTED' },
          batteryState: 'LOW',
          temperatureAsMeasured: 26.62,
        },
      ],
    },
  ],
  otherDevices: [
    { serialNumber: 'IB0000000001', type: 'IB02', connection: { state: 'CONNECTED' } },
  ],
};

const ROOMS = [
  {
    id: 1,
    name: 'Living Room',
    sensorDataPoints: { insideTemperature: { value: 19.87 }, humidity: { percentage: 53 } },
    setting: { power: 'ON', temperature: { value: 20.5 } },
    manualControlTermination: null,
    boostMode: null,
    heatingPower: { percentage: 37 },
    connection: { state: 'CONNECTED' },
    openWindow: null,
    nextScheduleChange: {
      start: '2026-12-09T22:00:00Z',
      setting: { power: 'ON', temperature: { value: 17 } },
    },
    nextTimeBlock: { start: '2026-12-09T22:00:00Z' },
  },
  {
    id: 2,
    name: 'Bedroom',
    sensorDataPoints: null,
    setting: { power: 'OFF', temperature: null },
    manualControlTermination: {
      type: 'TIMER',
      remainingTimeInSeconds: 1790,
      projectedExpiry: '2026-12-09T12:30:00Z',
    },
    boostMode: null,
    heatingPower: { percentage: 0 },
    connection: { state: 'DISCONNECTED' },
    openWindow: { activated: true, expiryInSeconds: 600 },
    nextScheduleChange: null,
    nextTimeBlock: null,
  },
];

const day = (dayType: string, blocks: [string, string, number | null][]) =>
  blocks.map(([start, end, celsius]) => ({
    dayType,
    start,
    end,
    setting:
      celsius === null
        ? { power: 'OFF', temperature: null }
        : { power: 'ON', temperature: { value: celsius } },
  }));

const SCHEDULE = {
  room: { id: 1, name: 'Living Room' },
  otherRooms: [{ id: 2, name: 'Bedroom' }],
  schedule: [
    ...day('TUESDAY', [
      ['06:30', '24:00', 17],
      ['00:00', '06:30', null],
    ]),
    ...day('MONDAY', [
      ['00:00', '07:00', 16.5],
      ['07:00', '24:00', 20.25],
    ]),
  ],
};

const hops = (path: string) => `hops /homes/${HOME_ID}/${path}`;

/** A tado answer of 429 with the quota used up. */
const quotaUsedUp = () =>
  new Response('{}', {
    status: 429,
    headers: {
      'ratelimit-policy': '"perday";q=20000;w=86400',
      ratelimit: '"perday";r=0;t=3600',
    },
  });

const NAMES = [
  'Living Room',
  'Bedroom',
  'VA0000000001',
  'IB0000000001',
  '19.87',
  '20.25',
  '20.12',
  '26.62',
];

describe('list_rooms', () => {
  it('lists rooms and devices from one bulk call, then from cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(hops('roomsAndDevices'), ROOMS_AND_DEVICES);

    const first = await call('list_rooms');
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      homeId: HOME_ID,
      rooms: [
        {
          roomId: 1,
          name: 'Living Room',
          devices: [
            {
              serialNumber: 'VA0000000001',
              type: 'VA04',
              model: 'Radiator Valve X',
              connected: true,
              battery: 'NORMAL',
              mounting: 'CALIBRATED',
              firmware: '245.1',
              measuredCelsius: 20.12,
              offsetCelsius: 0,
              childLock: false,
            },
          ],
          manualControlDefault: { endsWhen: 'TIMER', durationMinutes: 60 },
        },
        {
          roomId: 2,
          devices: [{ connected: false, battery: 'LOW', lastKnownCelsius: 26.62 }],
          manualControlDefault: { endsWhen: 'NEXT_TIME_BLOCK' },
        },
      ],
      otherDevices: [{ type: 'IB02', model: 'Bridge X', connected: true }],
      devicesNeedingAttention: 1,
      asOf: '2026-12-09T12:00:00.000Z',
    });
    const second = (first.structuredContent as { rooms: { devices: object[] }[] }).rooms[1];
    expect(second?.devices[0]).not.toHaveProperty('measuredCelsius');
    expect(second?.devices[0]).not.toHaveProperty('childLock');
    expect(tado.state.requests).toEqual([`hops /homes/${HOME_ID}/roomsAndDevices`]);

    await call('list_rooms', { homeId: HOME_ID });
    expect(tado.state.apiCalls).toBe(1);
    expect(audits(lines).map((a) => (a.details as Record<string, unknown>).tadoCalls)).toEqual([
      1, 0,
    ]);
    expectNoSecrets(lines, NAMES);
  });

  it('refuses a home outside the account without calling tado', async () => {
    const { call, tado } = await connect();
    const result = await call('list_rooms', { homeId: 999 });
    expect(result.isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('get_room_state', () => {
  it('answers every room from one call and later rooms from cache', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(hops('rooms'), ROOMS);

    const all = await call('get_room_state');
    expect(all.structuredContent).toMatchObject({
      homeId: HOME_ID,
      rooms: [
        {
          roomId: 1,
          name: 'Living Room',
          currentCelsius: 19.87,
          humidityPercent: 53,
          setting: { power: 'ON', targetCelsius: 20.5 },
          heatingPowerPercent: 37,
          mode: 'schedule',
          openWindow: false,
          connected: true,
          nextScheduleChange: {
            at: '2026-12-09T22:00:00Z',
            setting: { power: 'ON', targetCelsius: 17 },
          },
        },
        {
          roomId: 2,
          currentCelsius: null,
          humidityPercent: null,
          setting: { power: 'OFF', targetCelsius: null },
          mode: 'manual',
          manualControl: {
            endsWhen: 'TIMER',
            remainingMinutes: 30,
            endsAt: '2026-12-09T12:30:00Z',
          },
          openWindow: true,
          connected: false,
        },
      ],
    });

    const one = await call('get_room_state', { roomId: 2 });
    expect((one.structuredContent as { rooms: unknown[] }).rooms).toHaveLength(1);
    expect(tado.state.apiCalls).toBe(1);

    // The first call reported a 20,000/day quota, so the lifetime is 2 minutes.
    clock.now += 3 * 60_000;
    await call('get_room_state');
    expect(tado.state.apiCalls).toBe(2);
    expectNoSecrets(lines, NAMES);
  });

  it("never gives an offline room's last readings as current", async () => {
    const { call, tado, lines } = await connect();
    const [online] = ROOMS;
    tado.state.fixtures.set(hops('rooms'), [
      {
        ...online,
        sensorDataPoints: { insideTemperature: { value: 26.62 }, humidity: { percentage: 42 } },
        heatingPower: { percentage: 0 },
        connection: { state: 'DISCONNECTED' },
      },
      { ...online, id: 2 },
    ]);
    const result = await call('get_room_state');
    const { rooms } = result.structuredContent as { rooms: Record<string, unknown>[] };
    expect(rooms[0]).toMatchObject({
      connected: false,
      currentCelsius: null,
      humidityPercent: null,
      heatingPowerPercent: null,
      lastKnown: { celsius: 26.62, humidityPercent: 42 },
      // The target is tado's own, so it is still current.
      setting: { power: 'ON', targetCelsius: 20.5 },
    });
    expect(rooms[0]?.offlineNote).toMatch(/offline.*no current reading/);
    expect(rooms[1]).toMatchObject({ connected: true, currentCelsius: 19.87 });
    expect(rooms[1]).not.toHaveProperty('lastKnown');
    expect(rooms[1]).not.toHaveProperty('offlineNote');
    expectNoSecrets(lines, ['26.62']);
  });

  it('says not found for a room the home lacks', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(hops('rooms'), ROOMS);
    const result = await call('get_room_state', { roomId: 99 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/no such home, room or device/);
  });

  it('serves stale state when the quota is used up, and errors when nothing is cached', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(hops('rooms'), quotaUsedUp());
    const empty = await call('get_room_state');
    expect(empty.isError).toBe(true);
    expect(JSON.stringify(empty.content)).toMatch(/quota for today is used up/);

    const fresh = await connect();
    fresh.tado.state.fixtures.set(hops('rooms'), ROOMS);
    await fresh.call('get_room_state');
    fresh.tado.state.fixtures.set(hops('rooms'), quotaUsedUp());
    fresh.clock.now += 60 * 60_000;
    const stale = await fresh.call('get_room_state');
    expect(stale.isError).toBeFalsy();
    expect(stale.structuredContent).toMatchObject({ stale: true });
  });

  it('reports an unexpected answer as tado being unreachable', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(hops('rooms'), { not: 'a list' });
    const result = await call('get_room_state');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Could not reach tado/);
  });
});

describe('get_schedule', () => {
  it('groups blocks by weekday in order, then serves from cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(hops('rooms/1/schedule'), SCHEDULE);

    const result = await call('get_schedule', { roomId: 1 });
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      name: 'Living Room',
      timeZone: 'Europe/London',
      days: [
        {
          day: 'MONDAY',
          blocks: [
            { start: '00:00', end: '07:00', setting: { power: 'ON', targetCelsius: 16.5 } },
            { start: '07:00', end: '24:00', setting: { power: 'ON', targetCelsius: 20.25 } },
          ],
        },
        {
          day: 'TUESDAY',
          blocks: [
            { start: '00:00', end: '06:30', setting: { power: 'OFF', targetCelsius: null } },
            { start: '06:30', end: '24:00', setting: { power: 'ON', targetCelsius: 17 } },
          ],
        },
      ],
    });
    await call('get_schedule', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(1);
    expectNoSecrets(lines, NAMES);
  });

  it('maps tado 404 and 403 to tool errors', async () => {
    const { call, tado } = await connect();
    const missing = await call('get_schedule', { roomId: 7 });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/no such home, room or device/);

    tado.state.fixtures.set(hops('rooms/8/schedule'), new Response('{}', { status: 403 }));
    const forbidden = await call('get_schedule', { roomId: 8 });
    expect(forbidden.isError).toBe(true);
    expect(JSON.stringify(forbidden.content)).toMatch(/refused access/);
  });

  it('rejects bad room ids before calling tado', async () => {
    const { call, tado } = await connect();
    const result = await call('get_schedule', { roomId: -1 });
    expect(result.isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});
