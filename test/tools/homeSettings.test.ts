import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { rateLimited } from './fixtures.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const FEATURES = `hops /homes/${HOME_ID}/features`;
const FLOW_PATH = `/homes/${HOME_ID}/settings/flowTemperatureOptimization`;
const FLOW = `hops ${FLOW_PATH}`;
const PATCH = `PATCH hops ${FLOW_PATH}`;
const SERIAL = 'RU0000000000';

const flowBody = {
  maxFlowTemperature: 47,
  maxFlowTemperatureConstraints: { min: 25, max: 65 },
  openThermDeviceSerialNumber: SERIAL,
  hasMultipleBoilerControlDevices: false,
  autoAdaptation: { enabled: false, maxFlowTemperature: null },
};

const notFound = () => new Response('{"errors":[{"code":"not.found"}]}', { status: 404 });

describe('home settings tools', () => {
  it('have the right annotations', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    expect(byName.get('get_home_features')).toMatchObject({ readOnlyHint: true });
    expect(byName.get('get_flow_temperature')).toMatchObject({ readOnlyHint: true });
    expect(byName.get('set_flow_temperature')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });
});

describe('get_home_features', () => {
  it('lists features sorted, then serves them from cache until they expire', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(FEATURES, {
      availableFeatures: ['openWindowDetection', 'geofencing', 'careAndProtect', 'geofencing'],
      other: { ignored: true },
    });

    const result = await call('get_home_features', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      features: ['careAndProtect', 'geofencing', 'openWindowDetection'],
    });
    expect(result.structuredContent).toHaveProperty('asOf');
    expect(tado.state.apiCalls).toBe(1);

    await call('get_home_features', {});
    expect(tado.state.apiCalls).toBe(1);
    clock.now += 25 * 60 * 60_000;
    await call('get_home_features', {});
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1, features: 3 } });
    expectNoSecrets(lines, ['careAndProtect']);
  });

  it('drops anything that is not a feature name', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FEATURES, { availableFeatures: ['geofencing', 7, null, ''] });
    expect((await call('get_home_features', {})).structuredContent).toMatchObject({
      features: ['geofencing'],
    });

    const empty = await connect();
    empty.tado.state.fixtures.set(FEATURES, {});
    expect((await empty.call('get_home_features', {})).structuredContent).toMatchObject({
      features: [],
    });
  });

  it('serves stale features when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(FEATURES, { availableFeatures: ['geofencing'] });
    await call('get_home_features', {});
    clock.now += 25 * 60 * 60_000;
    tado.state.fixtures.set(FEATURES, rateLimited());
    const result = await call('get_home_features', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true, features: ['geofencing'] });
  });

  it('rejects unknown homes before calling tado', async () => {
    const { call, tado } = await connect();
    expect((await call('get_home_features', { homeId: 999 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('get_flow_temperature', () => {
  it('reports the setting without the serial, then serves it from cache', async () => {
    const { call, tado, lines, clock } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);

    const result = await call('get_flow_temperature', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      available: true,
      maxFlowTemperatureCelsius: 47,
      minAllowedCelsius: 25,
      maxAllowedCelsius: 65,
      hasMultipleBoilerControlDevices: false,
      autoAdaptation: { enabled: false, maxFlowTemperatureCelsius: null },
    });
    expect(JSON.stringify(result)).not.toContain(SERIAL);
    expect(tado.state.apiCalls).toBe(1);

    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(1);
    clock.now += 25 * 60 * 60_000;
    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(2);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1, available: true } });
    expectNoSecrets(lines, ['47', '65', SERIAL]);
  });

  it('reads a sparse or odd answer leniently', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FLOW, {
      maxFlowTemperature: 'hot',
      autoAdaptation: { enabled: true, maxFlowTemperature: 52 },
    });
    expect((await call('get_flow_temperature', {})).structuredContent).toMatchObject({
      available: true,
      maxFlowTemperatureCelsius: null,
      minAllowedCelsius: null,
      maxAllowedCelsius: null,
      hasMultipleBoilerControlDevices: null,
      autoAdaptation: { enabled: true, maxFlowTemperatureCelsius: 52 },
    });
  });

  it('answers available false on 404 and caches that answer', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(FLOW, notFound());
    const result = await call('get_flow_temperature', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ homeId: HOME_ID, available: false });
    expect(JSON.stringify(result.structuredContent)).toMatch(/OpenTherm/);
    expect(tado.state.apiCalls).toBe(1);

    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(1);

    const set = await call('set_flow_temperature', { autoAdaptation: true });
    expect(set.isError).toBe(true);
    expect(JSON.stringify(set.content)).toMatch(/OpenTherm/);
    expect(tado.state.writes).toHaveLength(0);
    expect(tado.state.apiCalls).toBe(1);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({ details: { tadoCalls: 1, available: false } });
  });

  it('serves a stale setting when the quota is used up', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);
    await call('get_flow_temperature', {});
    clock.now += 25 * 60 * 60_000;
    tado.state.fixtures.set(FLOW, rateLimited());
    const result = await call('get_flow_temperature', {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ stale: true, maxFlowTemperatureCelsius: 47 });
  });

  it('rejects unknown homes before calling tado', async () => {
    const { call, tado } = await connect();
    expect((await call('get_flow_temperature', { homeId: 999 })).isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('set_flow_temperature', () => {
  it('sends only the cap, returns the previous setting and forgets the cache', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);

    const result = await call('set_flow_temperature', { maxFlowTemperatureCelsius: 42 });
    expect(result.isError).toBeFalsy();
    expect(tado.state.writes).toEqual([
      { method: 'PATCH', host: 'hops', path: FLOW_PATH, body: { maxFlowTemperature: 42 } },
    ]);
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      maxFlowTemperatureCelsius: 42,
      autoAdaptation: false,
      previous: { maxFlowTemperatureCelsius: 47, autoAdaptation: false },
    });
    expect(result.structuredContent).toHaveProperty('previousAsOf');
    expect(JSON.stringify(result.structuredContent)).toMatch(
      /set_flow_temperature with maxFlowTemperatureCelsius 47 to put it back/,
    );
    expect(tado.state.apiCalls).toBe(2);

    // Forgotten: the next read asks tado.
    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(3);

    const [audit] = audits(lines);
    expect(audit).toMatchObject({
      details: { tadoCalls: 2, changedCap: true, changedAutoAdaptation: false },
    });
    expectNoSecrets(lines, ['42', '47', SERIAL]);
  });

  it('sends only autoAdaptation, or both, and reuses a fresh read', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);
    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(1);

    const auto = await call('set_flow_temperature', { autoAdaptation: true });
    expect(auto.isError).toBeFalsy();
    expect(tado.state.writes[0]?.body).toEqual({ autoAdaptation: { enabled: true } });
    expect(auto.structuredContent).toMatchObject({
      maxFlowTemperatureCelsius: 47,
      autoAdaptation: true,
    });
    expect(tado.state.apiCalls).toBe(2);

    const both = await call('set_flow_temperature', {
      maxFlowTemperatureCelsius: 55,
      autoAdaptation: false,
    });
    expect(both.isError).toBeFalsy();
    expect(tado.state.writes[1]?.body).toEqual({
      maxFlowTemperature: 55,
      autoAdaptation: { enabled: false },
    });
    // The first write forgot the cache, so this one read again.
    expect(tado.state.apiCalls).toBe(4);
  });

  it('re-reads a setting older than 5 minutes before writing', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);
    await call('get_flow_temperature', {});
    clock.now += 6 * 60_000;
    await call('set_flow_temperature', { autoAdaptation: true });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('refuses a cap outside the boiler range, or no input, without writing', async () => {
    const { call, tado } = await connect();
    const none = await call('set_flow_temperature', {});
    expect(none.isError).toBe(true);
    expect(JSON.stringify(none.content)).toMatch(/maxFlowTemperatureCelsius, autoAdaptation/);
    expect(tado.state.apiCalls).toBe(0);

    tado.state.fixtures.set(FLOW, flowBody);
    for (const value of [22, 70]) {
      const result = await call('set_flow_temperature', { maxFlowTemperatureCelsius: value });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/from 25 to 65/);
    }
    const schema = await call('set_flow_temperature', { maxFlowTemperatureCelsius: 90 });
    expect(schema.isError).toBe(true);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('explains a refused setting, and forgets the cache even then', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FLOW, flowBody);
    tado.state.fixtures.set(PATCH, new Response('{"errors":[]}', { status: 422 }));
    const result = await call('set_flow_temperature', { maxFlowTemperatureCelsius: 40 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/refused this flow temperature setting \(422\)/);
    expect(JSON.stringify(result.content)).toMatch(/nothing was changed/);
    expect(tado.state.writes).toHaveLength(1);
    expect(tado.state.apiCalls).toBe(2);
    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(3);
  });

  it('sends nothing when the quota is used up', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FLOW, rateLimited());
    const result = await call('set_flow_temperature', { autoAdaptation: true });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/quota/);
    expect(tado.state.writes).toHaveLength(0);
  });

  it('rejects unknown homes before calling tado', async () => {
    const { call, tado } = await connect();
    const result = await call('set_flow_temperature', { homeId: 999, autoAdaptation: true });
    expect(result.isError).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });
});

describe('flow temperature review fixes', () => {
  it('re-checks a cached "no OpenTherm" answer after an hour', async () => {
    const { call, tado, clock } = await connect();
    tado.state.fixtures.set(FLOW, notFound());
    await call('get_flow_temperature', {});
    clock.now += 30 * 60_000;
    await call('get_flow_temperature', {});
    expect(tado.state.apiCalls).toBe(1);
    clock.now += 31 * 60_000;
    tado.state.fixtures.set(FLOW, flowBody);
    const result = await call('get_flow_temperature', {});
    expect(result.structuredContent).toMatchObject({ available: true });
    expect(tado.state.apiCalls).toBe(2);
  });

  it('does not guess an unreported auto-adaptation in previous or undo', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(FLOW, { maxFlowTemperature: 50 });
    const result = await call('set_flow_temperature', { autoAdaptation: true });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      previous: { maxFlowTemperatureCelsius: 50, autoAdaptation: null },
    });
    expect(JSON.stringify(result.structuredContent)).toMatch(
      /did not report the previous auto-adaptation/,
    );
  });
});
