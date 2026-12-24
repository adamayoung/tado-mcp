import { describe, expect, it } from 'vitest';
import { todayIn } from '../../src/tools/dates.js';
import { HOME_ID } from '../fakeTado.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const ROOM = 7;
const DAY = '2026-12-01';
const REPORT_PATH = `my /api/v2/homes/${HOME_ID}/zones/${ROOM}/dayReport`;
const MINDER_PATH = `minder /v1/homes/${HOME_ID}/runningTimes`;

const ROOMS_PATH = `hops /homes/${HOME_ID}/rooms`;

/** The home's room list, for spotting rooms running times leave out. */
const homeRooms = (offline: number[] = []) =>
  [
    { id: ROOM, name: 'Room A' },
    { id: 8, name: 'Room B' },
  ].map((room) => ({
    ...room,
    connection: { state: offline.includes(room.id) ? 'DISCONNECTED' : 'CONNECTED' },
  }));

const temp = (celsius: number) => ({ celsius, fahrenheit: celsius * 1.8 + 32 });
const at = (time: string, date = DAY) => `${date}T${time}:00.000Z`;

/** A day report shaped like my.tado.com's (Europe/London in December is UTC). */
const dayReport = (date = DAY) => ({
  zoneType: 'HEATING',
  interval: { from: at('00:00', date), to: `${date}T23:59:59.999Z` },
  hoursInDay: 24,
  measuredData: {
    measuringDeviceConnected: {
      timeSeriesType: 'dataIntervals',
      valueType: 'boolean',
      dataIntervals: [
        { from: at('00:00', date), to: at('03:00', date), value: true },
        { from: at('03:00', date), to: at('03:30', date), value: false },
        { from: at('03:30', date), to: `${date}T23:59:59.999Z`, value: true },
      ],
    },
    insideTemperature: {
      timeSeriesType: 'dataPoints',
      valueType: 'temperature',
      min: temp(17.04),
      max: temp(21.5),
      dataPoints: [
        { timestamp: at('00:00', date), value: temp(17.04) },
        { timestamp: at('00:15', date), value: temp(17.2) },
        { timestamp: at('07:00', date), value: temp(19.5) },
        { timestamp: at('07:30', date), value: temp(21.5) },
      ],
    },
    humidity: {
      timeSeriesType: 'dataPoints',
      valueType: 'percentage',
      percentageUnit: 'UNIT_INTERVAL',
      dataPoints: [
        { timestamp: at('00:00', date), value: 0.552 },
        { timestamp: at('07:00', date), value: 0.6 },
      ],
    },
  },
  stripes: {
    timeSeriesType: 'dataIntervals',
    valueType: 'stripes',
    dataIntervals: [
      { from: at('00:00', date), to: at('09:00', date), value: { stripeType: 'HOME' } },
      {
        from: at('09:00', date),
        to: at('09:20', date),
        value: { stripeType: 'OPEN_WINDOW_DETECTED' },
      },
      {
        from: at('09:20', date),
        to: `${date}T23:59:59.999Z`,
        value: { stripeType: 'HOME', setting: { type: 'HEATING', power: 'ON' } },
      },
    ],
  },
  settings: {
    timeSeriesType: 'dataIntervals',
    valueType: 'heatingSetting',
    dataIntervals: [
      {
        from: at('00:00', date),
        to: at('06:30', date),
        value: { type: 'HEATING', power: 'ON', temperature: temp(17) },
      },
      {
        from: at('06:30', date),
        to: at('08:00', date),
        value: { type: 'HEATING', power: 'ON', temperature: temp(21) },
      },
      {
        from: at('08:00', date),
        to: at('12:00', date),
        value: { type: 'HEATING', power: 'ON', temperature: temp(21) },
      },
      {
        from: at('12:00', date),
        to: `${date}T23:59:59.999Z`,
        value: { type: 'HEATING', power: 'OFF', temperature: null },
      },
    ],
  },
  callForHeat: {
    timeSeriesType: 'dataIntervals',
    valueType: 'callForHeat',
    dataIntervals: [
      { from: at('00:00', date), to: at('06:30', date), value: 'NONE' },
      { from: at('06:30', date), to: at('07:00', date), value: 'HIGH' },
      { from: at('07:00', date), to: at('07:15', date), value: 'HIGH' },
      { from: at('07:15', date), to: at('08:00', date), value: 'LOW' },
      { from: at('08:00', date), to: `${date}T23:59:59.999Z`, value: 'NONE' },
    ],
  },
  weather: { condition: { dataIntervals: [] }, sunny: { dataIntervals: [] }, slots: {} },
});

const runningTimes = {
  runningTimes: [
    {
      startTime: '2026-12-01 00:00:00',
      endTime: '2026-12-02 00:00:00',
      runningTimeInSeconds: 5400,
      zones: [
        { id: ROOM, runningTimeInSeconds: 3600 },
        { id: 8, runningTimeInSeconds: 1800 },
      ],
    },
    {
      startTime: '2026-12-02 00:00:00',
      endTime: '2026-12-03 00:00:00',
      runningTimeInSeconds: 600,
      zones: [
        { id: ROOM, runningTimeInSeconds: 0 },
        { id: 8, runningTimeInSeconds: 600 },
      ],
    },
  ],
  summary: {
    startTime: '2026-12-01 00:00:00',
    endTime: '2026-12-03 00:00:00',
    totalRunningTimeInSeconds: 6000,
    meanInSecondsPerDay: 3000,
  },
  lastUpdated: '2026-12-03T06:00:00Z',
};

describe('get_room_history', () => {
  it("summarises a room's day and caches a past day", async () => {
    const { call, tado, lines } = await connect();
    const queries: string[] = [];
    tado.state.fixtures.set(REPORT_PATH, (url: URL) => {
      queries.push(url.search);
      return dayReport();
    });

    const result = await call('get_room_history', { roomId: ROOM, date: DAY });
    expect(result.isError).toBeFalsy();
    expect(queries).toEqual([`?date=${DAY}`]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      roomId: ROOM,
      date: DAY,
      timeZone: 'Europe/London',
      temperature: {
        unit: 'celsius',
        min: 17,
        max: 21.5,
        average: 18.8,
        hourly: [
          { hour: '00:00', average: 17.1 },
          { hour: '07:00', average: 20.5 },
        ],
      },
      humidity: { unit: 'percent', min: 55, max: 60, average: 58 },
      heating: {
        minutes: 90,
        minutesByLevel: { HIGH: 45, LOW: 45 },
        periods: [
          { from: '06:30', to: '07:15', level: 'HIGH' },
          { from: '07:15', to: '08:00', level: 'LOW' },
        ],
      },
      setpoints: [
        { from: '00:00', to: '06:30', power: 'ON', celsius: 17 },
        { from: '06:30', to: '12:00', power: 'ON', celsius: 21 },
        { from: '12:00', to: '24:00', power: 'OFF', celsius: null },
      ],
      events: [{ from: '09:00', to: '09:20', type: 'OPEN_WINDOW_DETECTED' }],
      sensorOfflineMinutes: 30,
      sensorOfflineNote: expect.stringMatching(/part of this day/) as string,
    });
    expect(result.structuredContent).not.toHaveProperty('partialDay');
    expect(tado.state.apiCalls).toBe(1);

    const again = await call('get_room_history', { roomId: ROOM, date: DAY });
    expect(again.structuredContent).toEqual(result.structuredContent);
    expect(tado.state.apiCalls).toBe(1);

    const [first, second] = audits(lines);
    expect(first).toMatchObject({
      tool: 'get_room_history',
      details: { tadoCalls: 1, periods: 2 },
    });
    expect(second).toMatchObject({ details: { tadoCalls: 0 } });
    // Temperatures and ids stay out of the logs.
    expectNoSecrets(lines, ['21.5', '17.04', 'OPEN_WINDOW', DAY]);
  });

  it('says heating is unknown, not 0, on a day the valve was offline throughout', async () => {
    const { call, tado } = await connect();
    const base = dayReport();
    const all = { from: at('00:00'), to: `${DAY}T23:59:59.999Z` };
    tado.state.fixtures.set(REPORT_PATH, {
      ...base,
      measuredData: { measuringDeviceConnected: { dataIntervals: [{ ...all, value: false }] } },
      stripes: {
        dataIntervals: [{ ...all, value: { stripeType: 'MEASURING_DEVICE_DISCONNECTED' } }],
      },
      callForHeat: { dataIntervals: [{ ...all, value: 'NONE' }] },
    });
    const result = await call('get_room_history', { roomId: ROOM, date: DAY });
    const content = result.structuredContent as Record<string, unknown>;
    expect(content).toMatchObject({
      temperature: null,
      heating: { minutes: null, periods: [] },
      sensorOfflineMinutes: 1440,
    });
    expect(content.sensorOfflineNote).toMatch(/unknown, not zero/);
    // Setpoints are tado's own, so they stand.
    expect(content.setpoints).toHaveLength(3);
  });

  it('trims to the requested local day when tado starts the report the evening before', async () => {
    const { call, tado } = await connect();
    const date = '2026-07-01';
    const base = dayReport(date);
    // BST: the local day is 2026-06-30T23:00Z to 2026-07-01T23:00Z; tado starts at 22:45Z.
    const early = '2026-06-30T22:45:00.000Z';
    const report = {
      ...base,
      interval: { from: early, to: '2026-07-01T23:00:00.000Z' },
      measuredData: {
        ...base.measuredData,
        insideTemperature: {
          dataPoints: [
            { timestamp: early, value: temp(30) },
            ...base.measuredData.insideTemperature.dataPoints,
          ],
        },
      },
      settings: {
        dataIntervals: [
          {
            from: early,
            to: at('05:30', date),
            value: { type: 'HEATING', power: 'ON', temperature: temp(17) },
          },
          {
            from: at('05:30', date),
            to: '2026-07-01T23:00:00.000Z',
            value: { type: 'HEATING', power: 'ON', temperature: temp(21) },
          },
        ],
      },
    };
    tado.state.fixtures.set(REPORT_PATH, report);
    const result = await call('get_room_history', { roomId: ROOM, date });
    const content = result.structuredContent as {
      temperature: { max: number; hourly: { hour: string }[] };
      setpoints: unknown[];
    };
    expect(content.temperature.max).toBe(21.5);
    expect(content.temperature.hourly.map((h) => h.hour)).toEqual(['01:00', '08:00']);
    expect(content.setpoints).toEqual([
      { from: '00:00', to: '06:30', power: 'ON', celsius: 17 },
      { from: '06:30', to: '24:00', power: 'ON', celsius: 21 },
    ]);
  });

  it('keeps the repeated hour apart on the day the clocks go back', async () => {
    const { call, tado } = await connect({ now: Date.parse('2026-10-27T12:00:00Z') });
    const date = '2026-10-25';
    const base = dayReport(date);
    // 00:30Z is 01:30 BST and 01:30Z is 01:30 GMT: two real hours, both labelled 01:00.
    tado.state.fixtures.set(REPORT_PATH, {
      ...base,
      interval: { from: '2026-10-24T23:00:00.000Z', to: '2026-10-26T00:00:00.000Z' },
      measuredData: {
        ...base.measuredData,
        insideTemperature: {
          dataPoints: [
            { timestamp: '2026-10-25T00:30:00.000Z', value: temp(18) },
            { timestamp: '2026-10-25T01:30:00.000Z', value: temp(20) },
          ],
        },
      },
    });
    const result = await call('get_room_history', { roomId: ROOM, date });
    const content = result.structuredContent as {
      temperature: { hourly: { hour: string; average: number }[] };
    };
    expect(content.temperature.hourly).toEqual([
      { hour: '01:00', average: 18 },
      { hour: '01:00', average: 20 },
    ]);
  });

  it("drops the next day's block that tado starts at 23:59", async () => {
    const { call, tado } = await connect();
    const end = `${DAY}T23:59:59.999Z`;
    const setpoint = (from: string, to: string, celsius: number) => ({
      from,
      to,
      value: { type: 'HEATING', power: 'ON', temperature: temp(celsius) },
    });
    tado.state.fixtures.set(REPORT_PATH, {
      ...dayReport(),
      settings: {
        dataIntervals: [
          setpoint(at('00:00'), at('23:00'), 17),
          setpoint(at('23:00'), at('23:59'), 18),
          setpoint(at('23:59'), end, 16),
        ],
      },
    });
    const result = await call('get_room_history', { roomId: ROOM, date: DAY });
    expect((result.structuredContent as { setpoints: unknown[] }).setpoints).toEqual([
      { from: '00:00', to: '23:00', power: 'ON', celsius: 17 },
      { from: '23:00', to: '24:00', power: 'ON', celsius: 18 },
    ]);
  });

  it('defaults to today, marked as a partial day', async () => {
    const { call, tado } = await connect();
    const today = todayIn('Europe/London');
    tado.state.fixtures.set(REPORT_PATH, (url: URL) =>
      dayReport(url.searchParams.get('date') ?? DAY),
    );
    const result = await call('get_room_history', { roomId: ROOM });
    expect(result.structuredContent).toMatchObject({ date: today, partialDay: true });
  });

  it('refuses future and malformed dates without calling tado', async () => {
    const { call, tado } = await connect();
    const future = await call('get_room_history', { roomId: ROOM, date: '2999-01-01' });
    expect(future.isError).toBe(true);
    expect(JSON.stringify(future.content)).toMatch(/future/);
    const bad = await call('get_room_history', { roomId: ROOM, date: '2026-02-30' });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toMatch(/not a valid date/);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('maps tado errors to tool errors', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(
      REPORT_PATH,
      new Response(JSON.stringify({ errors: [{ code: 'forbidden' }] }), { status: 403 }),
    );
    const forbidden = await call('get_room_history', { roomId: ROOM, date: DAY });
    expect(forbidden.isError).toBe(true);
    expect(JSON.stringify(forbidden.content)).toMatch(/Auto-Assist/);

    const missing = await call('get_room_history', { roomId: 99, date: DAY });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/no such home, room/);

    tado.state.fixtures.set(REPORT_PATH, { unexpected: true });
    const odd = await call('get_room_history', { roomId: ROOM, date: '2026-11-30' });
    expect(odd.isError).toBe(true);
    expect(JSON.stringify(odd.content)).toMatch(/Could not reach tado/);
    expectNoSecrets(lines);
  });

  it('serves a stale past report when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(REPORT_PATH, dayReport());
    await call('get_room_history', { roomId: ROOM, date: DAY });
    clock.now += 31 * 24 * 60 * 60 * 1000;
    tado.state.fixtures.set(
      REPORT_PATH,
      new Response('{}', {
        status: 429,
        headers: { ratelimit: '"perday";r=0;t=3600' },
      }),
    );
    const stale = await call('get_room_history', { roomId: ROOM, date: DAY });
    expect(stale.isError).toBeFalsy();
    expect(stale.structuredContent).toMatchObject({ stale: true, heating: { minutes: 90 } });

    const other = await call('get_room_history', { roomId: ROOM, date: '2026-11-30' });
    expect(other.isError).toBe(true);
    expect(JSON.stringify(other.content)).toMatch(/quota/);
  });
});

describe('get_heating_time', () => {
  it('reports minutes per day and room in one call, and caches it', async () => {
    const { call, tado, lines } = await connect();
    const queries: string[] = [];
    tado.state.fixtures.set(MINDER_PATH, (url: URL) => {
      queries.push(url.search);
      return runningTimes;
    });
    tado.state.fixtures.set(ROOMS_PATH, homeRooms());
    const result = await call('get_heating_time', { from: '2026-12-01', to: '2026-12-02' });
    expect(result.isError).toBeFalsy();
    expect(queries).toEqual(['?from=2026-12-01&to=2026-12-02']);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      from: '2026-12-01',
      to: '2026-12-02',
      days: [
        {
          date: '2026-12-01',
          minutes: 90,
          rooms: [
            { roomId: ROOM, name: 'Room A', minutes: 60 },
            { roomId: 8, name: 'Room B', minutes: 30 },
          ],
        },
        { date: '2026-12-02', minutes: 10 },
      ],
      totalMinutes: 100,
      averageMinutesPerDay: 50,
    });
    expect(result.structuredContent).not.toHaveProperty('incompleteRooms');

    const one = await call('get_heating_time', {
      roomId: ROOM,
      from: '2026-12-01',
      to: '2026-12-02',
    });
    expect(one.structuredContent).toMatchObject({
      roomId: ROOM,
      days: [
        { date: '2026-12-01', minutes: 60 },
        { date: '2026-12-02', minutes: 0 },
      ],
      totalMinutes: 60,
    });
    // The running times and the room list, once each.
    expect(tado.state.apiCalls).toBe(2);
    expect(audits(lines)[0]).toMatchObject({
      tool: 'get_heating_time',
      details: { days: 2, incompleteRooms: 0, tadoCalls: 2 },
    });
    expectNoSecrets(lines, ['2026-12-01']);
  });

  /** `runningTimes` with ROOM left out of its second day, or of both. */
  const without = (days: number) => ({
    ...runningTimes,
    runningTimes: runningTimes.runningTimes.map((entry, index) =>
      index < 2 - days ? entry : { ...entry, zones: entry.zones.filter(({ id }) => id !== ROOM) },
    ),
  });
  const range = { from: '2026-12-01', to: '2026-12-02' };

  it('lists a room tado leaves out of some days', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(MINDER_PATH, without(1));
    tado.state.fixtures.set(ROOMS_PATH, homeRooms([ROOM]));
    const result = await call('get_heating_time', range);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.incompleteRooms).toEqual([
      { roomId: ROOM, name: 'Room A', offlineNow: true, noDataDates: ['2026-12-02'] },
    ]);
    expect(content.incompleteRoomsNote).toMatch(/unknown rather than 0/);

    // One room: a day without data is null, and doesn't drag the average down.
    const one = await call('get_heating_time', { ...range, roomId: ROOM });
    expect(one.structuredContent).toMatchObject({
      days: [
        { date: '2026-12-01', minutes: 60 },
        { date: '2026-12-02', minutes: null },
      ],
      totalMinutes: 60,
      averageMinutesPerDay: 60,
      incompleteRooms: [{ roomId: ROOM, noDataDates: ['2026-12-02'] }],
    });
    expectNoSecrets(lines, ['Room A']);
  });

  it('answers for a room tado leaves out of every day, instead of not found', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(MINDER_PATH, without(2));
    tado.state.fixtures.set(ROOMS_PATH, homeRooms([ROOM]));
    const all = await call('get_heating_time', range);
    expect(all.structuredContent).toMatchObject({
      incompleteRooms: [{ roomId: ROOM, noDataDates: ['2026-12-01', '2026-12-02'] }],
    });
    const one = await call('get_heating_time', { ...range, roomId: ROOM });
    expect(one.isError).toBeFalsy();
    expect(one.structuredContent).toMatchObject({
      days: [{ minutes: null }, { minutes: null }],
      totalMinutes: null,
      averageMinutesPerDay: null,
      incompleteRooms: [{ roomId: ROOM, offlineNow: true }],
    });
  });

  it("flags today's minutes for a room that is offline now, but not past days", async () => {
    const { call, tado } = await connect();
    const today = todayIn('Europe/London');
    tado.state.fixtures.set(ROOMS_PATH, homeRooms([ROOM]));
    tado.state.fixtures.set(MINDER_PATH, runningTimes);
    const past = await call('get_heating_time', range);
    expect(past.structuredContent).not.toHaveProperty('incompleteRooms');
    const now = await call('get_heating_time', { from: today, to: today });
    expect(now.structuredContent).toMatchObject({
      incompleteRooms: [{ roomId: ROOM, offlineNow: true, noDataDates: [] }],
    });
  });

  it('still answers when the room list is unavailable, and says what it could not check', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(MINDER_PATH, without(1));
    const result = await call('get_heating_time', range);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      totalMinutes: 100,
      incompleteRooms: [{ roomId: ROOM, name: null, noDataDates: ['2026-12-02'] }],
      roomCheckNote: expect.stringMatching(/room list/) as string,
    });
  });

  it('defaults to today', async () => {
    const { call, tado } = await connect();
    const today = todayIn('Europe/London');
    const queries: string[] = [];
    tado.state.fixtures.set(MINDER_PATH, (url: URL) => {
      queries.push(url.search);
      return { runningTimes: [] };
    });
    const result = await call('get_heating_time');
    expect(queries).toEqual([`?from=${today}&to=${today}`]);
    expect(result.structuredContent).toMatchObject({ days: [], totalMinutes: 0 });
  });

  it('checks the range before calling tado', async () => {
    const { call, tado } = await connect();
    const backwards = await call('get_heating_time', { from: '2026-12-02', to: '2026-12-01' });
    expect(JSON.stringify(backwards.content)).toMatch(/must not be after/);
    const long = await call('get_heating_time', { from: '2026-10-01', to: '2026-12-01' });
    expect(JSON.stringify(long.content)).toMatch(/at most 31 days.*2026-10-31/);
    const future = await call('get_heating_time', { to: '2999-01-01' });
    expect(JSON.stringify(future.content)).toMatch(/future/);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('says so when the room is unknown, and maps tado errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(MINDER_PATH, runningTimes);
    tado.state.fixtures.set(ROOMS_PATH, homeRooms());
    const unknown = await call('get_heating_time', {
      roomId: 99,
      from: '2026-12-01',
      to: '2026-12-02',
    });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toMatch(/no such home, room/);

    tado.state.fixtures.set(
      MINDER_PATH,
      new Response('{}', { status: 403, headers: { 'Content-Type': 'application/json' } }),
    );
    const forbidden = await call('get_heating_time', { from: '2026-11-01', to: '2026-11-02' });
    expect(forbidden.isError).toBe(true);
    expect(JSON.stringify(forbidden.content)).toMatch(/Auto-Assist/);
  });

  it('refuses a home outside the account', async () => {
    const { call, tado } = await connect();
    const result = await call('get_heating_time', { homeId: 999 });
    expect(result.isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});
