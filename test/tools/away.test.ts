import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const AWAY_PATH = `/homes/${HOME_ID}/settings/away/rooms/1`;
const AWAY = `hops ${AWAY_PATH}`;
const PUT = `PUT hops ${AWAY_PATH}`;
const ROOMS = `hops /homes/${HOME_ID}/rooms`;
const roomsBody = [{ id: 1, name: 'Room', setting: { power: 'ON', temperature: { value: 20 } } }];

const onBody = { roomId: 1, mode: 'ON', awayTemperatureCelsius: 16.5, preheatingLevel: 'BALANCE' };
const offBody = { roomId: 1, mode: 'OFF', awayTemperatureCelsius: null, preheatingLevel: 'ECO' };

describe('away tools', () => {
  it('have the right annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    expect(byName.get('get_away_temperature')).toMatchObject({ readOnlyHint: true });
    expect(byName.get('set_away_temperature')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });
});

describe('get_away_temperature', () => {
  it('reports the setting, then serves it from cache until it expires', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(AWAY, onBody);

    const result = await call('get_away_temperature', { roomId: 1 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      mode: 'ON',
      awayTemperatureCelsius: 16.5,
      preheatingLevel: 'BALANCE',
    });
    expect(tado.state.apiCalls).toBe(1);

    await call('get_away_temperature', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(1);
    clock.now += 25 * 60 * 60_000;
    await call('get_away_temperature', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1 } });
    expectNoSecrets(lines, ['16.5', 'BALANCE']);
  });

  it('reports no temperature when the room is off while away, whatever tado sends', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, { roomId: 1, mode: 'OFF', awayTemperatureCelsius: 0 });
    const result = await call('get_away_temperature', { roomId: 1 });
    expect(result.structuredContent).toMatchObject({
      mode: 'OFF',
      awayTemperatureCelsius: null,
      preheatingLevel: null,
    });
  });

  it('serves a stale setting when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    await call('get_away_temperature', { roomId: 1 });
    clock.now += 25 * 60 * 60_000;
    tado.state.fixtures.set(AWAY, rateLimited());
    const result = await call('get_away_temperature', { roomId: 1 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true, awayTemperatureCelsius: 16.5 });
  });

  it('maps a missing room and an odd answer to tool errors', async () => {
    const { call, tado } = await connect();
    const missing = await call('get_away_temperature', { roomId: 7 });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/no such home, room or device/);

    tado.state.fixtures.set(AWAY, { mode: 'SOMETIMES' });
    const odd = await call('get_away_temperature', { roomId: 1 });
    expect(odd.isError).toBe(true);
    expect(JSON.stringify(odd.content)).toMatch(/Could not reach tado/);
  });

  it('rejects bad ids and unknown homes before calling tado', async () => {
    const { call, tado } = await connect();
    expect((await call('get_away_temperature', { roomId: -1 })).isError).toBe(true);
    expect((await call('get_away_temperature', { homeId: 999, roomId: 1 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('set_away_temperature', () => {
  it('keeps the cached setting when tado refuses the write for quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    tado.state.fixtures.set(PUT, rateLimited());
    const result = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 15,
    });
    expect(result.isError).toBe(true);
    const calls = tado.state.apiCalls;
    const read = await call('get_away_temperature', { roomId: 1 });
    expect(read.isError).toBeFalsy();
    expect(tado.state.apiCalls).toBe(calls);
  });

  it('writes the new temperature, keeps the preheating level and returns the undo', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(AWAY, onBody);

    const result = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 14.04,
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'PUT',
        host: 'hops',
        path: AWAY_PATH,
        body: { mode: 'ON', awayTemperatureCelsius: 14, preheatingLevel: 'BALANCE' },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: 1,
      mode: 'ON',
      awayTemperatureCelsius: 14,
      preheatingLevel: 'BALANCE',
      previous: { mode: 'ON', awayTemperatureCelsius: 16.5 },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/set_away_temperature/);
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 2 } });
    expectNoSecrets(lines, ['16.5', 'BALANCE']);
  });

  it('turns heating off while away with a null temperature', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    await call('set_away_temperature', { roomId: 1, mode: 'OFF' });
    expect(tado.state.writes[0]?.body).toEqual({
      mode: 'OFF',
      awayTemperatureCelsius: null,
      preheatingLevel: 'BALANCE',
    });
  });

  it('round-trips previous as an undo', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, offBody);
    const first = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 15,
    });
    const { previous } = first.structuredContent as {
      previous: { mode: string; awayTemperatureCelsius: number | null };
    };
    expect(previous).toEqual({ mode: 'OFF', awayTemperatureCelsius: null });
    await call('set_away_temperature', { roomId: 1, mode: previous.mode });
    expect(tado.state.writes[1]?.body).toEqual({
      mode: 'OFF',
      awayTemperatureCelsius: null,
      preheatingLevel: 'ECO',
    });
  });

  it('leaves out the preheating level when tado did not send one', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, { roomId: 1, mode: 'OFF', awayTemperatureCelsius: 0 });
    await call('set_away_temperature', { roomId: 1, mode: 'ON', temperatureCelsius: 12 });
    expect(tado.state.writes[0]?.body).toEqual({ mode: 'ON', awayTemperatureCelsius: 12 });
  });

  it('uses a recent cached read, re-reads an old one, and forgets it after the write', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    await call('get_away_temperature', { roomId: 1 });
    await call('set_away_temperature', { roomId: 1, mode: 'ON', temperatureCelsius: 15 });
    expect(tado.state.apiCalls).toBe(2);

    await call('get_away_temperature', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(3);

    clock.now += 60 * 60_000;
    tado.state.fixtures.set(AWAY, { ...onBody, awayTemperatureCelsius: 13 });
    const result = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 16,
    });
    expect(tado.state.apiCalls).toBe(5);
    expect(result.structuredContent).toMatchObject({
      previous: { mode: 'ON', awayTemperatureCelsius: 13 },
    });
  });

  it("forgets the rooms' state, whose away target follows this setting", async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    tado.state.fixtures.set(ROOMS, roomsBody);
    await call('get_room_state', {});
    const before = tado.state.apiCalls;
    expect(
      (await call('set_away_temperature', { roomId: 1, mode: 'ON', temperatureCelsius: 15 }))
        .isError,
    ).toBeFalsy();
    await call('get_room_state', {});
    expect(tado.state.apiCalls).toBe(before + 3);
  });

  it('explains a refused OFF without suggesting a temperature', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    tado.state.fixtures.set(PUT, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_away_temperature', { roomId: 1, mode: 'OFF' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused turning the away temperature off/);
    expect(JSON.stringify(result.content)).not.toMatch(/half degree/);
  });

  it('checks the input before calling tado', async () => {
    const { call, tado } = await connect();
    const noTemp = await call('set_away_temperature', { roomId: 1, mode: 'ON' });
    expect(noTemp.isError).toBe(true);
    expect(JSON.stringify(noTemp.content)).toMatch(/needs temperatureCelsius/);
    const offTemp = await call('set_away_temperature', {
      roomId: 1,
      mode: 'OFF',
      temperatureCelsius: 15,
    });
    expect(offTemp.isError).toBe(true);
    const tooHot = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 30,
    });
    expect(tooHot.isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('explains a refused value, and forgets the cache even then', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, onBody);
    tado.state.fixtures.set(PUT, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 15.3,
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this away setting \(422\)/);
    expect(tado.state.apiCalls).toBe(2);
    await call('get_away_temperature', { roomId: 1 });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AWAY, rateLimited());
    const result = await call('set_away_temperature', {
      roomId: 1,
      mode: 'ON',
      temperatureCelsius: 15,
    });
    expect(result.isError).toBe(true);
    expect(tado.state.writes).toEqual([]);
  });
});
