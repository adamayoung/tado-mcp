import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const VALVE = 'VA0000000001';
const SENSOR = 'SU0000000001';
const BRIDGE = 'IB0000000001';
const TOPOLOGY_PATH = `/homes/${HOME_ID}/roomsAndDevices`;
const TOPOLOGY = `hops ${TOPOLOGY_PATH}`;
const DEVICE_PATH = (serial: string) => `/homes/${HOME_ID}/roomsAndDevices/devices/${serial}`;
const PATCH = (serial: string) => `PATCH hops ${DEVICE_PATH(serial)}`;

const topology = (offset = -0.5, childLock = false) => ({
  rooms: [
    {
      roomId: 1,
      roomName: 'Living Room',
      deviceManualControlTermination: { type: 'TIMER', durationInSeconds: 7200 },
      devices: [
        {
          serialNumber: VALVE,
          type: 'VA04',
          connection: { state: 'CONNECTED' },
          temperatureAsMeasured: 21.3,
          temperatureOffset: offset,
          childLockEnabled: childLock,
        },
        {
          serialNumber: SENSOR,
          type: 'SU04',
          connection: { state: 'CONNECTED' },
          temperatureAsMeasured: 20.7,
          temperatureOffset: 0.3,
        },
      ],
    },
  ],
  otherDevices: [{ serialNumber: BRIDGE, type: 'IB02', connection: { state: 'CONNECTED' } }],
});

describe('device tools', () => {
  it('have the right annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of [
      'set_temperature_offset',
      'set_child_lock',
      'identify_device',
      'set_manual_control_default',
    ]) {
      expect(byName.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });
});

describe('set_temperature_offset', () => {
  it('patches the offset, returns the undo and forgets the devices', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());

    const result = await call('set_temperature_offset', {
      serialNumber: VALVE,
      offsetCelsius: -1.04,
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      { method: 'PATCH', host: 'hops', path: DEVICE_PATH(VALVE), body: { temperatureOffset: -1 } },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      serialNumber: VALVE,
      offsetCelsius: -1,
      previous: { offsetCelsius: -0.5 },
      previousAsOf: '2026-12-09T12:00:00.000Z',
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/set_temperature_offset/);
    expect(tado.state.apiCalls).toBe(2);

    // Forgotten: list_rooms asks tado again.
    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(3);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 2 } });
    expectNoSecrets(lines, [VALVE, '-0.5', '21.3']);
  });

  it('uses devices read in the last 5 minutes, and re-reads older ones', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(1);

    const fresh = await call('set_temperature_offset', { serialNumber: SENSOR, offsetCelsius: 0 });
    expect(fresh.structuredContent).toMatchObject({ previous: { offsetCelsius: 0.3 } });
    expect(tado.state.apiCalls).toBe(2);
    expect(tado.state.writes[0]?.body).toEqual({ temperatureOffset: 0 });

    await call('list_rooms');
    clock.now += 6 * 60_000;
    tado.state.fixtures.set(TOPOLOGY, topology(1.2));
    const old = await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: 0.5 });
    expect(old.structuredContent).toMatchObject({ previous: { offsetCelsius: 1.2 } });
    expect(tado.state.apiCalls).toBe(5);
  });

  it('round-trips previous as an undo', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    const first = await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: 2 });
    const { previous } = first.structuredContent as { previous: { offsetCelsius: number } };
    tado.state.fixtures.set(TOPOLOGY, topology(2));
    await call('set_temperature_offset', {
      serialNumber: VALVE,
      offsetCelsius: previous.offsetCelsius,
    });
    expect(tado.state.writes[1]?.body).toEqual({ temperatureOffset: -0.5 });
  });

  it('refuses devices without an offset, unknown serials and bad input before writing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());

    const bridge = await call('set_temperature_offset', { serialNumber: BRIDGE, offsetCelsius: 1 });
    expect(bridge.isError).toBe(true);
    expect(JSON.stringify(bridge.content)).toMatch(/no temperature offset/);

    const unknown = await call('set_temperature_offset', {
      serialNumber: 'VA9999999999',
      offsetCelsius: 1,
    });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toMatch(/list_rooms/);

    for (const args of [
      { serialNumber: VALVE, offsetCelsius: 10 },
      { serialNumber: VALVE, offsetCelsius: -10 },
      { serialNumber: '../rooms', offsetCelsius: 1 },
      { serialNumber: 'va0000000001', offsetCelsius: 1 },
      { homeId: 999, serialNumber: VALVE, offsetCelsius: 1 },
    ]) {
      expect((await call('set_temperature_offset', args)).isError).toBe(true);
    }
    expect(tado.state.writes).toEqual([]);
  });

  it('explains a refused offset and still forgets the devices', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(PATCH(VALVE), new Response('{}', { status: 422 }));
    const result = await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: 3 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this offset \(422\)/);
    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(3);
  });

  it('forgets room state, which the offset changes', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(`hops /homes/${HOME_ID}/rooms`, []);
    await call('get_room_state');
    await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: -0.25 });
    expect(tado.state.writes[0]?.body).toEqual({ temperatureOffset: -0.3 });
    expect(tado.state.apiCalls).toBe(3);
    await call('get_room_state');
    expect(tado.state.apiCalls).toBe(4);
  });

  it('keeps the cached devices when tado refuses the write for quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(PATCH(VALVE), rateLimited());
    const result = await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: 1 });
    expect(result.isError).toBe(true);
    const calls = tado.state.apiCalls;
    const rooms = await call('list_rooms');
    expect(rooms.isError).toBeFalsy();
    expect(tado.state.apiCalls).toBe(calls);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, rateLimited());
    const result = await call('set_temperature_offset', { serialNumber: VALVE, offsetCelsius: 1 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toEqual([]);
  });
});

describe('set_child_lock', () => {
  it('patches the lock and returns the undo', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());

    const result = await call('set_child_lock', { serialNumber: VALVE, enabled: true });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'PATCH',
        host: 'hops',
        path: DEVICE_PATH(VALVE),
        body: { childLockEnabled: true },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      roomId: 1,
      serialNumber: VALVE,
      childLock: true,
      previous: { childLock: false },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/set_child_lock/);

    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(3);
    expect(audits(lines)[0]).toMatchObject({ details: { tadoCalls: 2 } });
    expectNoSecrets(lines, [VALVE]);
  });

  it('refuses devices without a child lock', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    const result = await call('set_child_lock', { serialNumber: SENSOR, enabled: true });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/no child lock/);
    expect(tado.state.writes).toEqual([]);
  });
});

const IDENTIFY_PATH = (serial: string) => `${DEVICE_PATH(serial)}/identify`;
const GRAPHQL = 'POST graphql /apps/graphql';
const ROOM_PATH = `/homes/${HOME_ID}/roomsAndDevices/rooms/1`;

describe('identify_device', () => {
  it('asks hops to flash the device', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());

    const result = await call('identify_device', { serialNumber: VALVE });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      serialNumber: VALVE,
      identified: true,
      via: 'hops',
    });
    expect(tado.state.writes).toEqual([
      { method: 'POST', host: 'hops', path: IDENTIFY_PATH(VALVE), body: undefined },
    ]);
    expect(tado.state.apiCalls).toBe(2);

    // The device list stays cached: identifying changes nothing.
    await call('identify_device', { serialNumber: BRIDGE });
    expect(tado.state.apiCalls).toBe(3);
    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 2, via: 'hops' } });
    expectNoSecrets(lines, [VALVE, BRIDGE]);
  });

  it('falls back to the app API when hops has no identify endpoint', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(
      `POST hops ${IDENTIFY_PATH(SENSOR)}`,
      new Response('{}', { status: 404 }),
    );
    tado.state.fixtures.set(GRAPHQL, {
      data: { identifyDevice: { success: true, failureReason: null } },
    });

    const result = await call('identify_device', { serialNumber: SENSOR });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ via: 'graphql', identified: true });
    expect(tado.state.writes[1]).toEqual({
      method: 'POST',
      host: 'graphql',
      path: '/apps/graphql',
      body: {
        query: expect.stringContaining('identifyDevice') as unknown,
        variables: { deviceId: `${HOME_ID}:LINE_X:${SENSOR}` },
      },
    });
  });

  it('tells a refused GraphQL request apart from a device that did not flash', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(
      `POST hops ${IDENTIFY_PATH(VALVE)}`,
      new Response('{}', { status: 404 }),
    );
    tado.state.fixtures.set(GRAPHQL, { data: null, errors: [{ message: 'SECRET_REASON' }] });
    const result = await call('identify_device', { serialNumber: VALVE });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/refused the request/);
    expect(text).not.toMatch(/SECRET_REASON/);
  });

  it('reports a failed flash without passing on tado text', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(
      `POST hops ${IDENTIFY_PATH(VALVE)}`,
      new Response('{}', { status: 405 }),
    );
    tado.state.fixtures.set(GRAPHQL, {
      data: { identifyDevice: { success: false, failureReason: 'SECRET_REASON' } },
    });
    const result = await call('identify_device', { serialNumber: VALVE });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/could not make this device flash/);
    expect(text).not.toMatch(/SECRET_REASON/);
  });

  it('does not fall back after other errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(
      `POST hops ${IDENTIFY_PATH(VALVE)}`,
      new Response('{}', { status: 500 }),
    );
    const result = await call('identify_device', { serialNumber: VALVE });
    expect(result.isError).toBe(true);
    expect(tado.state.writes).toHaveLength(1);
  });

  it('refuses unknown and malformed serials before writing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    const unknown = await call('identify_device', { serialNumber: 'VA9999999999' });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toMatch(/list_rooms/);
    expect((await call('identify_device', { serialNumber: '../x' })).isError).toBe(true);
    expect(tado.state.writes).toEqual([]);
  });
});

describe('set_manual_control_default', () => {
  it('patches the room setting, returns the undo and forgets the rooms', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());

    const result = await call('set_manual_control_default', {
      roomId: 1,
      until: 'next_schedule_change',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'PATCH',
        host: 'hops',
        path: ROOM_PATH,
        body: { deviceManualControlTermination: { type: 'NEXT_TIME_BLOCK' } },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      until: 'next_schedule_change',
      previous: { until: 'timer', durationMinutes: 120 },
    });
    expect(tado.state.apiCalls).toBe(2);

    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(3);
    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 2, until: 'next_schedule_change' } });
    expectNoSecrets(lines);
  });

  it('sends a timer in seconds and reports other previous settings', async () => {
    const { call, tado } = await connect();
    const body = topology();
    const [room] = body.rooms;
    if (room !== undefined) room.deviceManualControlTermination = { type: 'MANUAL' } as never;
    tado.state.fixtures.set(TOPOLOGY, body);

    const result = await call('set_manual_control_default', {
      roomId: 1,
      until: 'timer',
      durationMinutes: 45,
    });
    expect(tado.state.writes[0]?.body).toEqual({
      deviceManualControlTermination: { type: 'TIMER', durationInSeconds: 2700 },
    });
    expect(result.structuredContent).toMatchObject({
      until: 'timer',
      durationMinutes: 45,
      previous: { until: 'until_resumed' },
    });
  });

  it('refuses mismatched duration, unknown rooms and bad input before writing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    const noDuration = await call('set_manual_control_default', { roomId: 1, until: 'timer' });
    expect(JSON.stringify(noDuration.content)).toMatch(/needs durationMinutes/);
    const extra = await call('set_manual_control_default', {
      roomId: 1,
      until: 'until_resumed',
      durationMinutes: 30,
    });
    expect(JSON.stringify(extra.content)).toMatch(/only goes with until timer/);
    const room = await call('set_manual_control_default', { roomId: 9, until: 'until_resumed' });
    expect(JSON.stringify(room.content)).toMatch(/No such room/);
    expect(
      (await call('set_manual_control_default', { roomId: 1, until: 'timer', durationMinutes: 2 }))
        .isError,
    ).toBe(true);
    expect(tado.state.writes).toEqual([]);
  });

  it('explains a refused setting and still forgets the rooms', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    tado.state.fixtures.set(`PATCH hops ${ROOM_PATH}`, new Response('{}', { status: 422 }));
    const result = await call('set_manual_control_default', {
      roomId: 1,
      until: 'timer',
      durationMinutes: 37,
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this setting \(422\); nothing/);
    const calls = tado.state.apiCalls;
    await call('list_rooms');
    expect(tado.state.apiCalls).toBe(calls + 1);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, rateLimited());
    const result = await call('set_manual_control_default', { roomId: 1, until: 'until_resumed' });
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toEqual([]);
  });
});

describe('manual control default wording', () => {
  it('list_rooms shows the setting in set_manual_control_default words', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TOPOLOGY, topology());
    const result = await call('list_rooms');
    expect(result.structuredContent).toMatchObject({
      rooms: [
        { manualControlDefault: { until: 'timer', endsWhen: 'TIMER', durationMinutes: 120 } },
      ],
    });
  });

  it('says when the previous setting cannot be put back with this tool', async () => {
    const { call, tado } = await connect();
    const body = topology();
    const [room] = body.rooms;
    if (room !== undefined) {
      room.deviceManualControlTermination = { type: 'TIMER', durationInSeconds: 120 };
    }
    tado.state.fixtures.set(TOPOLOGY, body);
    const result = await call('set_manual_control_default', { roomId: 1, until: 'until_resumed' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      previous: { until: 'timer', durationMinutes: 2 },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/cannot be expressed with this tool/);
  });
});
