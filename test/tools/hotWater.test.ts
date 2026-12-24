import { describe, expect, it } from 'vitest';
import { describe as describeState } from '../../src/tools/hotWater.js';
import { HOME_ID } from '../fakeTado.js';
import { DHW, dhwBody, forbidden, rateLimited } from './fixtures.js';
import { connect, expectNoSecrets } from './harness.js';

describe('get_hot_water_state', () => {
  it('reports on/off, mode, setpoint and next change, cached', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(DHW, dhwBody);
    const result = await call('get_hot_water_state');
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      available: true,
      on: true,
      mode: 'schedule',
      tadoState: 'SCHEDULE_ON',
      setpointCelsius: 55,
      setpointRangeCelsius: { min: 30, max: 65 },
      nextChange: { at: '2026-12-09T21:00:00Z' },
    });
    await call('get_hot_water_state');
    expect(tado.state.apiCalls).toBe(1);
    expectNoSecrets(lines, ['SCHEDULE_ON', '"55"']);
  });

  it('accepts the other shapes sources report', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, {
      state: 'BOOST',
      nextStateChange: { start: '2026-12-09T13:00:00Z', state: 'SCHEDULE_OFF' },
      setpoint: 50,
      setpointConstraints: 'odd',
    });
    const result = await call('get_hot_water_state');
    expect(result.structuredContent).toMatchObject({
      on: true,
      mode: 'boost',
      setpointCelsius: 50,
      nextChange: { at: '2026-12-09T13:00:00Z', state: 'SCHEDULE_OFF' },
    });
    expect(result.structuredContent).not.toHaveProperty('setpointRangeCelsius');
  });

  it("reports a boost's end without tado's nanoseconds", async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, {
      state: 'BOOST',
      nextStateChange: '2026-12-09T13:06:48.889965428Z',
    });
    const result = await call('get_hot_water_state');
    expect(result.structuredContent).toMatchObject({
      nextChange: { at: '2026-12-09T13:06:48Z' },
    });
  });

  it('says when tado does not control hot water, and remembers it', async () => {
    const { call, tado } = await connect();
    const result = await call('get_hot_water_state');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ available: false });
    await call('get_hot_water_state');
    expect(tado.state.apiCalls).toBe(1);
  });

  it('maps tado errors to tool errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(DHW, forbidden);
    expect(JSON.stringify((await call('get_hot_water_state')).content)).toMatch(/refused/);
    tado.state.fixtures.set(DHW, rateLimited);
    expect(JSON.stringify((await call('get_hot_water_state')).content)).toMatch(/quota/);
  });

  it('reads states as on/off and a mode', () => {
    expect(describeState('SCHEDULE_OFF')).toEqual({ on: false, mode: 'schedule' });
    expect(describeState('MANUAL_ON')).toEqual({ on: true, mode: 'manual' });
    expect(describeState('OFF')).toEqual({ on: false, mode: 'off' });
    expect(describeState('SOMETHING')).toEqual({ on: null, mode: 'unknown' });
  });
});
