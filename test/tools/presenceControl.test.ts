import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { DHW, dhwBody, rateLimited, STATE, stateBody } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const LOCK = `/api/v2/homes/${HOME_ID}/presenceLock`;
const DHW_BASE = `/homes/${HOME_ID}/programmer/domesticHotWater`;
const unprocessable = () => new Response('{"errors":[{"code":"x"}]}', { status: 422 });
const notFound = () => new Response('{}', { status: 404 });

const text = (result: unknown) => JSON.stringify((result as { content?: unknown }).content);

describe('set_presence', () => {
  it('locks presence to away, returns the previous state and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(STATE, stateBody);
    await call('get_presence', { includePhones: false });
    expect(tado.state.apiCalls).toBe(1);

    const result = await call('set_presence', { mode: 'away' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      done: true,
      presence: 'AWAY',
      mode: 'manual',
      previous: { presence: 'HOME', mode: 'auto' },
      undo: 'set_presence with mode auto',
    });
    expect(tado.state.writes).toEqual([
      { method: 'PUT', host: 'my', path: LOCK, body: { homePresence: 'AWAY' } },
    ]);
    // Previous state is read fresh, then one write.
    expect(tado.state.apiCalls).toBe(3);

    await call('get_presence', { includePhones: false });
    expect(tado.state.apiCalls).toBe(4);

    const audit = audits(lines).find((line) => line.tool === 'set_presence');
    expect(JSON.stringify(audit)).not.toMatch(/HOME|AWAY/);
    expectNoSecrets(lines, ['AWAY', '"HOME"']);
  });

  it('undoes to presence changed in the tado app since the last read', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, stateBody);
    await call('get_presence', { includePhones: false });
    tado.state.fixtures.set(STATE, { presence: 'AWAY', presenceLocked: true });
    const result = await call('set_presence', { mode: 'home' });
    expect(result.structuredContent).toMatchObject({
      previous: { presence: 'AWAY', mode: 'manual' },
      undo: 'set_presence with mode away',
    });
  });

  it('locks to home, reading the previous state when not cached', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, { presence: 'AWAY', presenceLocked: true });
    const result = await call('set_presence', { mode: 'home' });
    expect(result.structuredContent).toMatchObject({
      presence: 'HOME',
      previous: { presence: 'AWAY', mode: 'manual' },
      undo: 'set_presence with mode away',
    });
    expect(tado.state.writes[0]).toMatchObject({ method: 'PUT', body: { homePresence: 'HOME' } });
    expect(tado.state.apiCalls).toBe(2);
  });

  it('without a subscription (no presenceLocked), undoes to the previous presence, not auto', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, { presence: 'HOME' });
    const result = await call('set_presence', { mode: 'away' });
    expect(result.structuredContent).toMatchObject({
      previous: { presence: 'HOME', mode: 'manual' },
      undo: 'set_presence with mode home',
    });
  });

  it('forgets cached room state too, since presence changes room targets', async () => {
    const { call, tado } = await connect();
    const rooms = `hops /homes/${HOME_ID}/rooms`;
    tado.state.fixtures.set(rooms, []);
    tado.state.fixtures.set(STATE, stateBody);
    await call('get_room_state', {});
    await call('set_presence', { mode: 'away' });
    const calls = tado.state.apiCalls;
    await call('get_room_state', {});
    expect(tado.state.apiCalls).toBe(calls + 1);
  });

  it('hands back to geofencing with a DELETE', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, { presence: 'AWAY', presenceLocked: true });
    const result = await call('set_presence', { mode: 'auto' });
    expect(result.structuredContent).toMatchObject({ mode: 'auto', done: true });
    expect(tado.state.writes).toEqual([
      { method: 'DELETE', host: 'my', path: LOCK, body: undefined },
    ]);
  });

  it('explains a 422 on auto (no Auto-Assist)', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, stateBody);
    tado.state.fixtures.set(`DELETE my ${LOCK}`, unprocessable);
    const result = await call('set_presence', { mode: 'auto' });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Auto-Assist/);
  });

  it('reports other refusals, unknown homes and the quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, stateBody);
    tado.state.fixtures.set(`PUT my ${LOCK}`, unprocessable);
    expect(text(await call('set_presence', { mode: 'away' }))).toMatch(/refused this change/);

    expect(text(await call('set_presence', { homeId: 999, mode: 'away' }))).toMatch(/no such home/);

    const quota = await connect();
    quota.tado.state.fixtures.set(STATE, rateLimited);
    expect(text(await quota.call('set_presence', { mode: 'away' }))).toMatch(/quota/);
    expect(quota.tado.state.writes).toEqual([]);
  });
});

describe('set_hot_water', () => {
  it('boosts, returns the previous state and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(DHW, dhwBody);
    const result = await call('set_hot_water', { action: 'boost' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      done: true,
      action: 'boost',
      previous: { on: true, mode: 'schedule', tadoState: 'SCHEDULE_ON', setpointCelsius: 55 },
      undo: 'set_hot_water with action stop_boost',
    });
    expect(tado.state.writes).toEqual([
      { method: 'POST', host: 'hops', path: `${DHW_BASE}/boost`, body: { boost: 'ON' } },
    ]);
    expect(tado.state.apiCalls).toBe(2);

    await call('get_hot_water_state');
    expect(tado.state.apiCalls).toBe(3);
    expectNoSecrets(lines, ['SCHEDULE_ON', '"55"']);
  });

  it('puts a manual setpoint back after a boost, reading it fresh', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, dhwBody);
    await call('get_hot_water_state');
    tado.state.fixtures.set(DHW, { ...dhwBody, state: 'MANUAL_ON', setpoint: 46.3 });
    const result = await call('set_hot_water', { action: 'boost' });
    expect(result.structuredContent).toMatchObject({
      previous: { mode: 'manual', setpointCelsius: 46.3 },
      undo: expect.stringMatching(
        /action stop_boost, then again with action setpoint and setpointCelsius 46\.3/,
      ) as string,
    });
  });

  it.each(['MANUAL_OFF', 'OFF'])('never offers to heat water that was %s', async (state) => {
    for (const action of ['boost', 'resume_schedule']) {
      const { call, tado } = await connect();
      tado.state.fixtures.set(DHW, { ...dhwBody, state });
      const result = await call('set_hot_water', { action });
      const { undo } = result.structuredContent as { undo: string };
      expect(undo).toMatch(/turn it off again in the tado app/);
      expect(undo).not.toMatch(/setpoint/);
    }
  });

  it('stops a boost and resumes the schedule', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, { ...dhwBody, state: 'BOOST_ON' });
    const stop = await call('set_hot_water', { action: 'stop_boost' });
    expect(stop.structuredContent).toMatchObject({ undo: 'set_hot_water with action boost' });
    await call('set_hot_water', { action: 'resume_schedule' });
    expect(tado.state.writes).toEqual([
      // stop_boost resumes the schedule: boost OFF would leave a manual OFF with no end.
      { method: 'POST', host: 'hops', path: `${DHW_BASE}/resumeSchedule`, body: undefined },
      { method: 'POST', host: 'hops', path: `${DHW_BASE}/resumeSchedule`, body: undefined },
    ]);
  });

  it('sets a setpoint within the reported range, keeping temperatures out of logs', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(DHW, {
      ...dhwBody,
      state: 'MANUAL_ON',
      setpoint: 46.3,
      setpointConstraints: { min: 40, max: 60 },
    });
    const result = await call('set_hot_water', { action: 'setpoint', setpointCelsius: 53.74 });
    expect(result.structuredContent).toMatchObject({
      setpointCelsius: 53.7,
      previous: { mode: 'manual', setpointCelsius: 46.3 },
      undo: 'set_hot_water with action setpoint and setpointCelsius 46.3',
    });
    expect(tado.state.writes).toEqual([
      {
        method: 'POST',
        host: 'hops',
        path: `${DHW_BASE}/manualControl`,
        body: { setpoint: 53.7 },
      },
    ]);
    const audit = audits(lines).find((line) => line.tool === 'set_hot_water');
    expect(JSON.stringify(audit)).not.toMatch(/53\.7|46\.3/);
    expectNoSecrets(lines, ['53.7', '46.3']);

    const outside = await call('set_hot_water', { action: 'setpoint', setpointCelsius: 65 });
    expect(text(outside)).toMatch(/between 40 and 60/);
    expect(tado.state.writes).toHaveLength(1);
  });

  it('falls back to 30-65 without a reported range, and checks the arguments', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, { state: 'SCHEDULE_OFF' });
    expect(text(await call('set_hot_water', { action: 'setpoint', setpointCelsius: 70 }))).toMatch(
      /between 30 and 65/,
    );
    expect(text(await call('set_hot_water', { action: 'setpoint' }))).toMatch(/Pass setpoint/);
    expect(text(await call('set_hot_water', { action: 'boost', setpointCelsius: 50 }))).toMatch(
      /only goes with/,
    );
    expect(tado.state.writes).toEqual([]);
  });

  it('changes nothing when the home has no hot water', async () => {
    const { call, tado } = await connect();
    const result = await call('set_hot_water', { action: 'boost' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ done: false, available: false });
    expect(tado.state.writes).toEqual([]);
  });

  it('maps write errors: 404, 422 and the quota', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, dhwBody);
    tado.state.fixtures.set(`POST hops ${DHW_BASE}/boost`, notFound);
    expect(text(await call('set_hot_water', { action: 'boost' }))).toMatch(/no hot water/);
    tado.state.fixtures.set(`POST hops ${DHW_BASE}/resumeSchedule`, unprocessable);
    expect(text(await call('set_hot_water', { action: 'resume_schedule' }))).toMatch(
      /refused this change/,
    );
    tado.state.fixtures.set(`POST hops ${DHW_BASE}/boost`, rateLimited);
    expect(text(await call('set_hot_water', { action: 'boost' }))).toMatch(/quota/);
  });
});
