import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const HOLIDAY_PATH = `/homes/${HOME_ID}/settings/holidayMode`;
const HOLIDAY = `hops ${HOLIDAY_PATH}`;
const PATCH = `PATCH hops ${HOLIDAY_PATH}`;
const ROOMS = `hops /homes/${HOME_ID}/rooms`;
const roomsBody = [{ id: 1, name: 'Room', setting: { power: 'ON', temperature: { value: 20 } } }];

const roomSettings = { awayTemperature: 12.5, preheating: 'OFF' };
const hotWaterSettings = { power: 'OFF' };

/** A holiday well in the future (times in UTC; the test home is Europe/London). */
const booked = {
  enabled: true,
  active: false,
  startDate: '2030-07-01T08:00:00Z',
  endDate: '2030-07-10T18:30:00Z',
  roomSettings,
  hotWaterSettings,
};
const off = { ...booked, enabled: false };

type Fake = Awaited<ReturnType<typeof connect>>['tado'];

/** Makes the PATCH land: later reads see the body merged into the stored setting. */
function applyWrites(tado: Fake, stored: Record<string, unknown>) {
  let current = { ...stored };
  tado.state.fixtures.set(HOLIDAY, () => current);
  tado.state.fixtures.set(PATCH, () => {
    const last = tado.state.writes.at(-1);
    current = { ...current, ...(last?.body as Record<string, unknown>) };
    return new Response(null, { status: 204 });
  });
}

describe('holiday tools', () => {
  it('have the right annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    expect(byName.get('get_holiday_mode')).toMatchObject({ readOnlyHint: true });
    expect(byName.get('set_holiday_mode')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe('get_holiday_mode', () => {
  it('reports a booked holiday in local time, then serves it from cache until it expires', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(HOLIDAY, booked);

    const result = await call('get_holiday_mode', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      enabled: true,
      status: 'scheduled',
      start: '2030-07-01T09:00',
      end: '2030-07-10T19:30',
      timeZone: 'Europe/London',
      roomSettings,
      hotWaterSettings,
    });
    expect(tado.state.apiCalls).toBe(1);

    await call('get_holiday_mode', {});
    expect(tado.state.apiCalls).toBe(1);
    clock.now += 61 * 60_000;
    await call('get_holiday_mode', {});
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1 } });
    expectNoSecrets(lines, ['2030-07', '12.5']);
  });

  it('works out active, ended and off from the dates', async () => {
    const { call, tado, clock } = await connect();
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    tado.state.fixtures.set(HOLIDAY, {
      enabled: true,
      startDate: iso(now - 3_600_000),
      endDate: iso(now + 3_600_000),
    });
    expect((await call('get_holiday_mode', {})).structuredContent).toMatchObject({
      status: 'active',
    });

    clock.now += 2 * 60 * 60_000;
    tado.state.fixtures.set(HOLIDAY, {
      enabled: true,
      startDate: '2020-01-01T00:00:00Z',
      endDate: '2020-01-02T00:00:00Z',
    });
    expect((await call('get_holiday_mode', {})).structuredContent).toMatchObject({
      status: 'ended',
    });

    clock.now += 2 * 60 * 60_000;
    tado.state.fixtures.set(HOLIDAY, {});
    expect((await call('get_holiday_mode', {})).structuredContent).toMatchObject({
      enabled: false,
      status: 'off',
      start: null,
      end: null,
      roomSettings: null,
    });
  });

  it('serves a stale setting when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(HOLIDAY, booked);
    await call('get_holiday_mode', {});
    clock.now += 2 * 60 * 60_000;
    tado.state.fixtures.set(HOLIDAY, rateLimited());
    const result = await call('get_holiday_mode', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true, enabled: true });
  });

  it('says holiday mode needs Auto-Assist when tado has none for the home', async () => {
    const { call } = await connect();
    const result = await call('get_holiday_mode', {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Auto-Assist/);
  });

  it('rejects unknown homes before calling tado', async () => {
    const { call, tado } = await connect();
    expect((await call('get_holiday_mode', { homeId: 999 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('set_holiday_mode', () => {
  it('books a holiday from local times, reads it back and returns the undo', async () => {
    const { call, tado, lines } = await connect();
    applyWrites(tado, off);

    const result = await call('set_holiday_mode', {
      enabled: true,
      start: '2030-08-01T07:30',
      end: '2030-08-08T20:00',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'PATCH',
        host: 'hops',
        path: HOLIDAY_PATH,
        body: {
          enabled: true,
          startDate: '2030-08-01T06:30:00Z',
          endDate: '2030-08-08T19:00:00Z',
        },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      enabled: true,
      status: 'scheduled',
      start: '2030-08-01T07:30',
      end: '2030-08-08T20:00',
      verified: true,
      previous: { enabled: false, start: '2030-07-01T09:00', end: '2030-07-10T19:30' },
    });
    expect(result.structuredContent).not.toHaveProperty('warning');
    expect(JSON.stringify(result.structuredContent)).toMatch(
      /set_holiday_mode with enabled false, start 2030-07-01T09:00 and end 2030-07-10T19:30/,
    );
    // Read before, write, read back.
    expect(tado.state.requests).toEqual([HOLIDAY, PATCH, HOLIDAY]);
    expect(tado.state.apiCalls).toBe(3);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 3, verified: true } });
    expectNoSecrets(lines, ['2030-08', '2030-07']);
  });

  it('takes Z and offset times as given', async () => {
    const { call, tado } = await connect();
    applyWrites(tado, off);
    const result = await call('set_holiday_mode', {
      enabled: true,
      start: '2030-08-01T07:30Z',
      end: '2030-08-08T20:00:00+02:00',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes[0]?.body).toEqual({
      enabled: true,
      startDate: '2030-08-01T07:30:00Z',
      endDate: '2030-08-08T18:00:00Z',
    });
  });

  it('re-enables the stored dates with a minimal body, and cancels the same way', async () => {
    const { call, tado } = await connect();
    applyWrites(tado, off);
    const on = await call('set_holiday_mode', { enabled: true });
    expect(on.isError).toBeFalsy();
    expect(tado.state.writes[0]?.body).toEqual({ enabled: true });

    const cancel = await call('set_holiday_mode', { enabled: false });
    expect(cancel.isError).toBeFalsy();
    expect(tado.state.writes[1]?.body).toEqual({ enabled: false });
    expect(cancel.structuredContent).toMatchObject({
      enabled: false,
      status: 'off',
      previous: { enabled: true },
    });
    // The first write's read-back was cached, and forgotten after the second write.
    expect(tado.state.apiCalls).toBe(5);
  });

  it("forgets the rooms' state, which a holiday starting or ending changes", async () => {
    const { call, tado } = await connect();
    applyWrites(tado, off);
    tado.state.fixtures.set(ROOMS, roomsBody);
    await call('get_room_state', {});
    const before = tado.state.apiCalls;
    expect((await call('set_holiday_mode', { enabled: true })).isError).toBeFalsy();
    await call('get_room_state', {});
    // Read, PATCH, read-back, then the rooms again.
    expect(tado.state.apiCalls).toBe(before + 4);
  });

  it('suggests turning it off with the old dates to undo a holiday that had ended', async () => {
    const { call, tado } = await connect();
    applyWrites(tado, {
      ...booked,
      startDate: '2020-01-01T08:00:00Z',
      endDate: '2020-01-02T08:00:00Z',
    });
    const result = await call('set_holiday_mode', {
      enabled: true,
      start: '2030-08-01T08:00',
      end: '2030-08-02T08:00',
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.structuredContent)).toMatch(
      /enabled false, start 2020-01-01T08:00/,
    );
  });

  it('keeps the stored start when only the end changes', async () => {
    const { call, tado } = await connect();
    applyWrites(tado, booked);
    await call('set_holiday_mode', { enabled: true, end: '2030-07-12T10:00' });
    expect(tado.state.writes[0]?.body).toEqual({
      enabled: true,
      startDate: '2030-07-01T08:00:00Z',
      endDate: '2030-07-12T09:00:00Z',
    });
  });

  it('says so when tado answers OK but does not save the change', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(HOLIDAY, off);
    const result = await call('set_holiday_mode', {
      enabled: true,
      start: '2030-08-01T08:00',
      end: '2030-08-02T08:00',
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/did not save it: holiday mode is now off/);
    expect(tado.state.writes).toHaveLength(1);
    expect(tado.state.apiCalls).toBe(3);
  });

  it('warns when tado changed the room or hot water settings while saving', async () => {
    const { call, tado } = await connect();
    let current: Record<string, unknown> = off;
    tado.state.fixtures.set(HOLIDAY, () => current);
    tado.state.fixtures.set(PATCH, () => {
      current = { ...booked, hotWaterSettings: { power: 'ON' } };
      return new Response(null, { status: 204 });
    });
    const result = await call('set_holiday_mode', { enabled: true });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ verified: true });
    expect(JSON.stringify(result.structuredContent)).toMatch(/changed the holiday's room or hot/);
  });

  it('reports an unconfirmed change when the read-back fails', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(HOLIDAY, off);
    tado.state.fixtures.set(PATCH, () => {
      tado.state.fixtures.set(HOLIDAY, new Response('{}', { status: 500 }));
      return new Response(null, { status: 204 });
    });
    const result = await call('set_holiday_mode', { enabled: false });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ enabled: false, verified: false });
    expect(tado.state.writes).toHaveLength(1);
  });

  it('checks the input before writing', async () => {
    const { call, tado, clock } = await connect();
    const bad = async (args: Record<string, unknown>, message: RegExp) => {
      const result = await call('set_holiday_mode', args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(message);
    };
    await bad({ enabled: true, start: '2030-08-01T08:15', end: '2030-08-02T08:00' }, /half hour/);
    await bad({ enabled: true, start: '2030-02-30T08:00', end: '2030-03-02T08:00' }, /valid/);
    // Impossible hours and months are input errors, not failures inside the time-zone maths.
    await bad({ enabled: true, start: '2030-08-01T25:00', end: '2030-08-02T08:00' }, /valid/);
    await bad({ enabled: true, start: '2030-13-01T08:00', end: '2031-01-02T08:00' }, /valid/);
    await bad({ enabled: true, start: 'tomorrow' }, /YYYY-MM-DDTHH:MM/);
    expect(tado.state.apiCalls).toBe(0);

    tado.state.fixtures.set(HOLIDAY, {});
    await bad({ enabled: true }, /pass both start and end/);
    await bad({ enabled: true, start: '2030-08-02T08:00', end: '2030-08-01T08:00' }, /after start/);
    await bad({ enabled: true, start: '2030-01-01T08:00', end: '2031-06-01T08:00' }, /366 days/);
    await bad({ enabled: true, start: '2020-01-01T08:00', end: '2020-01-02T08:00' }, /past/);
    clock.now += 2 * 60 * 60_000;
    tado.state.fixtures.set(HOLIDAY, {
      enabled: false,
      startDate: '2020-01-01T00:00:00Z',
      endDate: '2020-01-02T00:00:00Z',
    });
    await bad({ enabled: true }, /already ended/);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('explains a refused holiday, and forgets the cache even then', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(HOLIDAY, off);
    tado.state.fixtures.set(PATCH, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_holiday_mode', { enabled: true });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this holiday \(422\)/);
    expect(tado.state.apiCalls).toBe(2);
    await call('get_holiday_mode', {});
    expect(tado.state.apiCalls).toBe(3);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(HOLIDAY, rateLimited());
    const result = await call('set_holiday_mode', { enabled: false });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toHaveLength(0);
  });
});
