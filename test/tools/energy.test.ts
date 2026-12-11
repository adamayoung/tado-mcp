import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDays, todayIn } from '../../src/tools/dates.js';
import { HOME_ID } from '../fakeTado.js';
import { DHW, dhwBody, rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const TARIFFS_PATH = `/api/homes/${HOME_ID}/tariffs`;
const READINGS_PATH = `/api/homes/${HOME_ID}/meterReadings`;
const TARIFFS = `energy ${TARIFFS_PATH}`;
const READINGS = `energy ${READINGS_PATH}`;
const POST_TARIFF = `POST energy ${TARIFFS_PATH}`;
const POST_READING = `POST energy ${READINGS_PATH}`;

const OLD_TARIFF = '11111111-2222-4333-8444-555555555555';
const NEW_TARIFF = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const tariffs = [
  {
    id: OLD_TARIFF,
    homeId: HOME_ID,
    unit: 'kWh',
    startDate: '2025-04-01',
    endDate: '2026-03-31',
    tariffInCents: 6.37,
    lastUpdated: '2025-04-02T09:00:00Z',
  },
  {
    id: NEW_TARIFF,
    homeId: HOME_ID,
    unit: 'kWh',
    startDate: '2026-04-01',
    tariffInCents: 5.91,
    lastUpdated: '2026-04-02T09:00:00Z',
  },
];
const tariffsBody = { tariffs };

const READING_A = '0f0f0f0f-1111-4222-8333-444444444444';
const READING_B = '0e0e0e0e-1111-4222-8333-444444444444';
const readings = [
  { id: READING_A, homeId: HOME_ID, reading: 12_345, date: '2026-11-01' },
  { id: READING_B, homeId: HOME_ID, reading: 12_987, date: '2026-12-01' },
];
const readingsBody = { readings };

const DAY = 24 * 60 * 60_000;

describe('energy tools', () => {
  it('have the right annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ['get_energy_tariffs', 'get_meter_readings']) {
      expect(byName.get(name)).toMatchObject({ readOnlyHint: true });
    }
    for (const name of ['add_energy_tariff', 'add_meter_reading']) {
      expect(byName.get(name)).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
    }
    for (const name of ['delete_energy_tariff', 'delete_meter_reading']) {
      expect(byName.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });
});

describe('get_energy_tariffs', () => {
  it('lists tariffs newest first, then serves them from cache until they expire', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);

    const result = await call('get_energy_tariffs');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      tariffs: [
        {
          tariffId: NEW_TARIFF,
          unit: 'kWh',
          pricePerUnit: 5.91,
          startDate: '2026-04-01',
          endDate: null,
        },
        {
          tariffId: OLD_TARIFF,
          unit: 'kWh',
          pricePerUnit: 6.37,
          startDate: '2025-04-01',
          endDate: '2026-03-31',
        },
      ],
    });
    expect(tado.state.apiCalls).toBe(1);
    expect(tado.state.requests).toEqual([TARIFFS]);

    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(1);
    clock.now += DAY + 60_000;
    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1, count: 2 } });
    expectNoSecrets(lines, ['5.91', '6.37', NEW_TARIFF, OLD_TARIFF]);
  });

  it('accepts a bare list and numeric ids', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, [{ id: 42, unit: 'm3', tariffInCents: 80 }]);
    const result = await call('get_energy_tariffs');
    expect(result.structuredContent).toMatchObject({
      tariffs: [{ tariffId: '42', unit: 'm3', pricePerUnit: 80, startDate: null, endDate: null }],
    });
  });

  it('serves stale tariffs when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    clock.now += 2 * DAY;
    tado.state.fixtures.set(TARIFFS, rateLimited());
    const result = await call('get_energy_tariffs');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true });
  });

  it('maps an odd answer and a missing endpoint to tool errors', async () => {
    const { call, tado } = await connect();
    const missing = await call('get_energy_tariffs');
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/no Energy IQ data for this home/);
    tado.state.fixtures.set(TARIFFS, { tariffs: 'none' });
    const odd = await call('get_energy_tariffs');
    expect(odd.isError).toBe(true);
    expect(JSON.stringify(odd.content)).toMatch(/Could not reach tado/);
  });
});

describe('add_energy_tariff', () => {
  it('posts the tariff, returns the new id and undo, and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    const created = 'cccccccc-dddd-4eee-8fff-000000000000';
    tado.state.fixtures.set(POST_TARIFF, {
      id: created,
      homeId: HOME_ID,
      unit: 'm3',
      startDate: '2026-12-01',
      tariffInCents: 72.35,
    });

    const result = await call('add_energy_tariff', {
      unit: 'm3',
      pricePerUnit: 72.349,
      startDate: '2026-12-01',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'POST',
        host: 'energy',
        path: TARIFFS_PATH,
        body: { unit: 'm3', startDate: '2026-12-01', tariffInCents: 72.35 },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      tariffId: created,
      unit: 'm3',
      pricePerUnit: 72.35,
      startDate: '2026-12-01',
      endDate: null,
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/delete_energy_tariff/);
    expect(tado.state.apiCalls).toBe(2);

    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(3);

    expect(audits(lines)[1]).toMatchObject({ details: { tadoCalls: 1 } });
    expectNoSecrets(lines, ['72.35', created]);
  });

  it('sends an end date and copes with no answer body', async () => {
    const { call, tado } = await connect();
    const result = await call('add_energy_tariff', {
      unit: 'kWh',
      pricePerUnit: 25,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes[0]?.body).toEqual({
      unit: 'kWh',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      tariffInCents: 25,
    });
    expect(result.structuredContent).toMatchObject({ tariffId: null });
    expect(JSON.stringify(result.structuredContent)).toMatch(/get_energy_tariffs/);
  });

  it('checks the input before calling tado', async () => {
    const { call, tado } = await connect();
    const bad = [
      { unit: 'kWh', pricePerUnit: 25, startDate: '2026-02-30' },
      { unit: 'kWh', pricePerUnit: 25, startDate: '2026/01/01' },
      { unit: 'kWh', pricePerUnit: 25, startDate: '2026-02-01', endDate: '2026-01-31' },
      { unit: 'kWh', pricePerUnit: 0, startDate: '2026-01-01' },
      { unit: 'kWh', pricePerUnit: 0.001, startDate: '2026-01-01' },
      { unit: 'kWh', pricePerUnit: 1001, startDate: '2026-01-01' },
      { unit: 'litres', pricePerUnit: 25, startDate: '2026-01-01' },
    ];
    for (const args of bad) {
      expect((await call('add_energy_tariff', args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(tado.state.apiCalls).toBe(0);
  });

  it('explains a 400, and forgets the cache even then', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    tado.state.fixtures.set(POST_TARIFF, new Response('{"message":"bad"}', { status: 400 }));
    const result = await call('add_energy_tariff', {
      unit: 'kWh',
      pricePerUnit: 6.5,
      startDate: '2026-12-01',
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/refused this tariff \(400\)/);
    expect(text).toMatch(/whole number/);
    expect(text).toMatch(/nothing was saved/);
    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(3);
  });

  it('treats a 2xx with a message and no id as refused, without passing tado text on', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    tado.state.fixtures.set(POST_TARIFF, { message: 'tado-internal-detail' });
    const result = await call('add_energy_tariff', {
      unit: 'kWh',
      pricePerUnit: 6.5,
      startDate: '2026-12-01',
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/refused this tariff and nothing was saved/);
    expect(text).not.toMatch(/tado-internal-detail/);
    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(3);
  });

  it("keeps Energy IQ's own rate limits apart from the tado quota", async () => {
    const { call, tado, quota, session, clock } = await connect();
    tado.state.fixtures.set(TARIFFS, rateLimited());
    const refused = await call('get_energy_tariffs');
    expect(refused.isError).toBe(true);
    // Not described as the daily quota, which get_api_usage would show as fine.
    expect(JSON.stringify(refused.content)).toMatch(/fewer calls to this service/);
    expect(JSON.stringify(refused.content)).not.toMatch(/get_api_usage/);
    // A 429 from energy-insights neither blocks nor overwrites the tado quota.
    expect(quota.blockedForSeconds(session.accountKey)).toBe(0);
    tado.state.fixtures.set(DHW, dhwBody);
    expect((await call('get_hot_water_state')).isError).toBeFalsy();

    // And a used-up tado quota does not stop Energy IQ calls.
    tado.state.fixtures.set(DHW, rateLimited());
    clock.now += 20 * 60_000;
    await call('get_hot_water_state', {});
    expect(quota.blockedForSeconds(session.accountKey)).toBeGreaterThan(0);
    tado.state.fixtures.delete(TARIFFS);
    tado.state.fixtures.set(TARIFFS, { tariffs: [] });
    const result = await call('add_energy_tariff', {
      unit: 'kWh',
      pricePerUnit: 6.5,
      startDate: '2026-12-01',
    });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toHaveLength(1);
  });
});

describe('delete_energy_tariff', () => {
  it('deletes a known tariff, returns it as previous and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);

    const result = await call('delete_energy_tariff', { tariffId: OLD_TARIFF });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'DELETE',
        host: 'energy',
        path: `${TARIFFS_PATH}/${OLD_TARIFF}`,
        body: undefined,
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      deleted: true,
      previous: {
        tariffId: OLD_TARIFF,
        unit: 'kWh',
        pricePerUnit: 6.37,
        startDate: '2025-04-01',
        endDate: '2026-03-31',
      },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/add_energy_tariff/);
    expect(tado.state.apiCalls).toBe(2);
    expect(audits(lines)[0]).toMatchObject({ details: { tadoCalls: 2 } });

    await call('get_energy_tariffs');
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, ['6.37', OLD_TARIFF]);
  });

  it("matches an id in any case and deletes it under tado's own spelling", async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    const result = await call('delete_energy_tariff', { tariffId: NEW_TARIFF.toUpperCase() });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes[0]?.path).toBe(`${TARIFFS_PATH}/${NEW_TARIFF}`);
    expect(tado.state.apiCalls).toBe(2);
  });

  it('round-trips previous through add_energy_tariff', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    const deleted = await call('delete_energy_tariff', { tariffId: OLD_TARIFF });
    const { previous } = deleted.structuredContent as {
      previous: { unit: string; pricePerUnit: number; startDate: string; endDate: string };
    };
    const added = await call('add_energy_tariff', {
      unit: previous.unit,
      pricePerUnit: previous.pricePerUnit,
      startDate: previous.startDate,
      endDate: previous.endDate,
    });
    expect(added.isError).toBeFalsy();
    expect(tado.state.writes[1]?.body).toEqual({
      unit: 'kWh',
      startDate: '2025-04-01',
      endDate: '2026-03-31',
      tariffInCents: 6.37,
    });
  });

  it('refuses an unknown id without deleting, after asking tado once more', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    const result = await call('delete_energy_tariff', {
      tariffId: '99999999-2222-4333-8444-555555555555',
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/no tariff with that id/);
    expect(tado.state.writes).toEqual([]);
    expect(tado.state.apiCalls).toBe(2);
  });

  it('finds a tariff added in the app since the list was cached', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, { tariffs: [tariffs[0]] });
    await call('get_energy_tariffs');
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    const result = await call('delete_energy_tariff', { tariffId: NEW_TARIFF });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toHaveLength(1);
    expect(tado.state.apiCalls).toBe(3);
  });

  it('re-reads a list older than 5 minutes, so previous is current', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    await call('get_energy_tariffs');
    clock.now += 10 * 60_000;
    const changed = tariffs.map((t) => (t.id === NEW_TARIFF ? { ...t, tariffInCents: 6.2 } : t));
    tado.state.fixtures.set(TARIFFS, { tariffs: changed });
    const result = await call('delete_energy_tariff', { tariffId: NEW_TARIFF });
    expect(result.structuredContent).toMatchObject({ previous: { pricePerUnit: 6.2 } });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('says an entry is already gone when the DELETE finds nothing', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, tariffsBody);
    tado.state.fixtures.set(
      `DELETE energy ${TARIFFS_PATH}/${NEW_TARIFF}`,
      new Response('{}', { status: 404 }),
    );
    const result = await call('delete_energy_tariff', { tariffId: NEW_TARIFF });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/already deleted/);
  });

  it('answers dates as YYYY-MM-DD even when tado sends date-times', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(TARIFFS, [
      { id: OLD_TARIFF, unit: 'm3', startDate: '2026-01-01T00:00:00Z', tariffInCents: 80 },
    ]);
    const result = await call('get_energy_tariffs');
    expect(result.structuredContent).toMatchObject({
      tariffs: [{ startDate: '2026-01-01', endDate: null }],
    });
  });

  it('refuses ids that could change the path before calling tado', async () => {
    const { call, tado } = await connect();
    for (const tariffId of ['../tariffs', 'a/b', 'x?y=1', '']) {
      expect((await call('delete_energy_tariff', { tariffId })).isError, tariffId).toBe(true);
    }
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('get_meter_readings', () => {
  it('lists readings newest first, limited, then serves them from cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(READINGS, readingsBody);

    const result = await call('get_meter_readings');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      total: 2,
      readings: [
        { readingId: READING_B, date: '2026-12-01', reading: 12_987 },
        { readingId: READING_A, date: '2026-11-01', reading: 12_345 },
      ],
    });
    expect(tado.state.apiCalls).toBe(1);

    const one = await call('get_meter_readings', { limit: 1 });
    expect(one.structuredContent).toMatchObject({
      total: 2,
      readings: [{ readingId: READING_B }],
    });
    expect((one.structuredContent as { readings: unknown[] }).readings).toHaveLength(1);
    expect(tado.state.apiCalls).toBe(1);

    expect(audits(lines)[0]).toMatchObject({ details: { tadoCalls: 1, count: 2 } });
    expectNoSecrets(lines, ['12345', '12987', READING_A, READING_B]);
  });

  it('accepts a bare list and numeric ids', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(READINGS, [{ id: 7, reading: 100, date: '2026-10-01' }]);
    const result = await call('get_meter_readings');
    expect(result.structuredContent).toMatchObject({
      readings: [{ readingId: '7', date: '2026-10-01', reading: 100 }],
    });
  });

  it('serves stale readings when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(READINGS, readingsBody);
    await call('get_meter_readings');
    clock.now += 2 * DAY;
    tado.state.fixtures.set(READINGS, rateLimited());
    const result = await call('get_meter_readings');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true, total: 2 });
  });

  it('bounds limit', async () => {
    const { call, tado } = await connect();
    expect((await call('get_meter_readings', { limit: 0 })).isError).toBe(true);
    expect((await call('get_meter_readings', { limit: 101 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('add_meter_reading', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts today's reading by default, returns the id and forgets the cache", async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(READINGS, readingsBody);
    await call('get_meter_readings');
    const created = '0d0d0d0d-1111-4222-8333-444444444444';
    const today = todayIn('Europe/London');
    tado.state.fixtures.set(POST_READING, {
      id: created,
      homeId: HOME_ID,
      date: today,
      reading: 13_050,
    });

    const result = await call('add_meter_reading', { reading: 13_050 });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'POST',
        host: 'energy',
        path: READINGS_PATH,
        body: { date: today, reading: 13_050 },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      readingId: created,
      date: today,
      reading: 13_050,
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/delete_meter_reading/);

    await call('get_meter_readings');
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, ['13050', created]);
  });

  it("uses the home's time zone for today", async () => {
    // 23:30 UTC on 9 December is already 10 December in Auckland.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-09T23:30:00Z') });
    const { call, tado } = await connect({
      homes: [{ id: HOME_ID, name: 'Home', timeZone: 'Pacific/Auckland' }],
    });
    await call('add_meter_reading', { reading: 1 });
    expect(tado.state.writes[0]?.body).toEqual({ date: '2026-12-10', reading: 1 });
  });

  it('refuses a future or invalid date and a bad reading before calling tado', async () => {
    const { call, tado } = await connect();
    const tomorrow = addDays(todayIn('Europe/London'), 1);
    const future = await call('add_meter_reading', { reading: 1, date: tomorrow });
    expect(future.isError).toBe(true);
    expect(JSON.stringify(future.content)).toMatch(/in the future/);
    expect((await call('add_meter_reading', { reading: 1, date: '2026-11-31' })).isError).toBe(
      true,
    );
    expect((await call('add_meter_reading', { reading: -1 })).isError).toBe(true);
    expect((await call('add_meter_reading', { reading: 1.5 })).isError).toBe(true);
    expect((await call('add_meter_reading', { reading: 2e9 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('treats a 2xx with a message and no id as refused', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(POST_READING, { message: 'tado-internal-detail' });
    const result = await call('add_meter_reading', { reading: 5, date: '2026-12-01' });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/refused this meter reading and nothing was saved/);
    expect(text).not.toMatch(/tado-internal-detail/);
  });

  it('explains a 422', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(POST_READING, new Response('{}', { status: 422 }));
    const result = await call('add_meter_reading', { reading: 5 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this meter reading \(422\)/);
    expect(tado.state.writes).toHaveLength(1);
  });
});

describe('delete_meter_reading', () => {
  it('deletes a known reading, returns it as previous and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(READINGS, readingsBody);
    await call('get_meter_readings');

    const result = await call('delete_meter_reading', { readingId: READING_A });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      {
        method: 'DELETE',
        host: 'energy',
        path: `${READINGS_PATH}/${READING_A}`,
        body: undefined,
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      deleted: true,
      previous: { readingId: READING_A, date: '2026-11-01', reading: 12_345 },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(/add_meter_reading/);
    expect(tado.state.apiCalls).toBe(2);
    expect(audits(lines)[1]).toMatchObject({ details: { tadoCalls: 1 } });

    await call('get_meter_readings');
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, ['12345', READING_A]);
  });

  it('refuses an unknown id without deleting', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(READINGS, readingsBody);
    const result = await call('delete_meter_reading', {
      readingId: '0a0a0a0a-1111-4222-8333-444444444444',
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/no meter reading with that id/);
    expect(tado.state.writes).toEqual([]);
    expect(tado.state.apiCalls).toBe(1);
  });

  it('refuses bad ids before calling tado', async () => {
    const { call, tado } = await connect();
    for (const readingId of ['..', 'a%2Fb', 'a b', 'x'.repeat(65)]) {
      expect((await call('delete_meter_reading', { readingId })).isError, readingId).toBe(true);
    }
    expect(tado.state.apiCalls).toBe(0);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(READINGS, rateLimited());
    const result = await call('delete_meter_reading', { readingId: READING_A });
    expect(result.isError).toBe(true);
    expect(tado.state.writes).toEqual([]);
  });
});

describe('delete_meter_reading undo', () => {
  it('says when a reading cannot be added back exactly', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(READINGS, [{ id: READING_A, reading: 123.4, date: '2026-11-01' }]);
    const result = await call('delete_meter_reading', { readingId: READING_A });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.structuredContent)).toMatch(/not a whole number/);
  });
});
