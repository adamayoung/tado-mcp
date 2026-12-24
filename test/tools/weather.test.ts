import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { AIR, airBody, forbidden, rateLimited, WEATHER, weatherBody } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

describe('get_weather', () => {
  it('reports outside conditions and serves a repeat from cache', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(WEATHER, weatherBody);
    const first = await call('get_weather');
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toEqual({
      homeId: HOME_ID,
      outsideTemperatureCelsius: 7.84,
      solarIntensityPercent: 41.3,
      condition: 'CLOUDY_PARTLY',
      measuredAt: '2026-12-09T11:55:00.000Z',
      asOf: new Date(clock.now).toISOString(),
    });
    expect(tado.state.apiCalls).toBe(1);

    clock.now += 60_000;
    await call('get_weather');
    expect(tado.state.apiCalls).toBe(1);
    expect(audits(lines).map((a) => (a.details as Record<string, unknown>).tadoCalls)).toEqual([
      1, 0,
    ]);
    expectNoSecrets(lines, ['7.84', 'CLOUDY_PARTLY']);
  });

  it('copes with missing readings', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(WEATHER, {});
    expect((await call('get_weather')).structuredContent).toMatchObject({
      outsideTemperatureCelsius: null,
      solarIntensityPercent: null,
      condition: null,
    });
  });

  it('maps tado errors to tool errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(WEATHER, rateLimited);
    const limited = await call('get_weather');
    expect(limited.isError).toBe(true);
    expect(JSON.stringify(limited.content)).toMatch(/quota/);
    expect(tado.state.apiCalls).toBe(1);
    // Blocked until the refill: no more calls spent.
    await call('get_weather');
    expect(tado.state.apiCalls).toBe(1);

    const unknown = await call('get_weather', { homeId: 999 });
    expect(JSON.stringify(unknown.content)).toMatch(/no such home/);
  });

  it('serves stale data once the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(WEATHER, weatherBody);
    await call('get_weather');
    clock.now += 2 * 60 * 60_000;
    tado.state.fixtures.set(WEATHER, rateLimited);
    const stale = await call('get_weather');
    expect(stale.isError).toBeFalsy();
    expect(stale.structuredContent).toMatchObject({ stale: true, condition: 'CLOUDY_PARTLY' });
  });

  it('reports an unexpected answer as tado failing', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(WEATHER, { outsideTemperature: { celsius: 'warm' } });
    const result = await call('get_weather');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Could not reach tado/);
    expectNoSecrets(lines, ['warm']);
  });
});

describe('get_air_comfort', () => {
  it('reports freshness and per-room comfort, cached', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(AIR, airBody);
    const result = await call('get_air_comfort');
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      airFreshness: 'FAIR',
      lastOpenWindow: '2026-12-09T08:12:00Z',
      rooms: [
        { roomId: 1, temperature: 'COMFY', humidity: 'HUMID' },
        { roomId: 2, temperature: 'COLD', humidity: 'COMFY' },
      ],
    });
    expect(result.structuredContent).not.toHaveProperty('noReadingNote');
    await call('get_air_comfort');
    expect(tado.state.apiCalls).toBe(1);
    expect(tado.state.requests).toEqual([`hops /homes/${HOME_ID}/airComfort`]);
    expectNoSecrets(lines, ['FAIR', 'COMFY', 'HUMID']);
  });

  it('explains a room with no comfort level', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AIR, {
      ...airBody,
      comfort: [...airBody.comfort, { roomId: 3, temperatureLevel: null, humidityLevel: null }],
    });
    const content = (await call('get_air_comfort')).structuredContent as Record<string, unknown>;
    expect(content.rooms).toContainEqual({ roomId: 3, temperature: null, humidity: null });
    expect(content.noReadingNote).toMatch(/offline/);
  });

  it('says when tado refuses or has no air comfort', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(AIR, forbidden);
    expect(JSON.stringify((await call('get_air_comfort')).content)).toMatch(/subscription/);
    tado.state.fixtures.delete(AIR);
    expect(JSON.stringify((await call('get_air_comfort')).content)).toMatch(/no such/);
  });
});
