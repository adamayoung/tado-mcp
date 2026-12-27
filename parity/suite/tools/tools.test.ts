import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WEATHER, weatherBody } from '../../../test/tools/fixtures.js';
import { fake } from '../../support/fake.js';
import { goldenServer } from '../../support/golden.js';
import { account, callTool, expectNoSecrets, HOME_ID, post, rpc } from '../../support/mcp.js';
import { Server } from '../../support/server.js';

let server: Server;
beforeAll(async () => {
  server = await Server.start();
});
afterAll(() => server.remove());

const ROOMS = `hops /homes/${HOME_ID}/rooms`;
const room = {
  id: 1,
  name: 'Living Room',
  sensorDataPoints: { insideTemperature: { value: 19.37 }, humidity: { percentage: 48 } },
  setting: { power: 'ON', temperature: { value: 21 } },
  manualControlTermination: null,
  heatingPower: { percentage: 35 },
  connection: { state: 'CONNECTED' },
  openWindow: null,
};

describe('The tool catalogue', () => {
  it('is the golden one, complete and in order', async () => {
    const { token } = await account();
    const { tools } = (await post(server, token, rpc('tools/list'))).body.result;
    expect(tools).toEqual(goldenServer().tools);
  });
});

describe('A read tool', () => {
  it('asks tado once, answers from cache after that, and tracks the quota', async () => {
    const { token, clientId, secrets } = await account();
    await fake.set({ fixtures: { [WEATHER]: { body: weatherBody } } });
    const first = (await callTool(server, token, 'get_weather')).body.result;
    expect(first.structuredContent).toMatchObject({
      outsideTemperatureCelsius: weatherBody.outsideTemperature.celsius,
    });
    const second = (await callTool(server, token, 'get_weather')).body.result;
    expect(second.structuredContent.asOf).toBe(first.structuredContent.asOf);
    expect((await fake.read()).requests).toEqual([WEATHER]);

    const usage = (await callTool(server, token, 'get_api_usage')).body.result;
    expect(usage.structuredContent).toMatchObject({
      known: true,
      dailyLimit: 20_000,
      remaining: 18_999,
      blocked: false,
    });
    const audits = await server.audits(clientId, 3);
    expect(audits.map(({ details }) => (details as { tadoCalls?: number }).tadoCalls)).toEqual([
      1,
      0,
      undefined,
    ]);
    await expectNoSecrets(server, secrets);
  });

  it('reports bad arguments as a tool error', async () => {
    const { token } = await account();
    const res = await callTool(server, token, 'get_room_state', { roomId: 'x' });
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
    expect((await fake.read()).apiCalls).toBe(0);
  });

  it('stops calling tado once the quota is used up', async () => {
    const { token, clientId } = await account();
    await fake.set({ quotaUsedUp: true });
    for (const name of ['get_weather', 'get_room_state']) {
      const { result } = (await callTool(server, token, name)).body;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('about 60 minutes');
    }
    expect((await fake.read()).apiCalls).toBe(1);
    expect(await server.audits(clientId, 2)).toMatchObject([
      { outcome: 'error', errorClass: 'quota' },
      { outcome: 'error', errorClass: 'quota' },
    ]);
  });

  it.each([
    [401, 'auth'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [422, 'invalid'],
    [500, 'upstream'],
    // Tokens only go where we send them: a redirect is never followed.
    [302, 'upstream'],
  ])('turns a %i from tado into a tool error', async (status, errorClass) => {
    const { token, clientId } = await account();
    const headers = { location: 'https://my.tado.com/api/v2/me' };
    await fake.set({ fixtures: { [WEATHER]: { status, headers, body: { secret: 'tado-text' } } } });
    const { result } = (await callTool(server, token, 'get_weather')).body;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('tado-text');
    expect((await fake.read()).requests).toEqual([WEATHER]);
    expect((await server.audits(clientId, 1))[0]).toMatchObject({ outcome: 'error', errorClass });
  });
});

describe('A write tool', () => {
  it('sends tado exactly this, says how to undo it, and forgets what it cached', async () => {
    const { token, secrets } = await account();
    await fake.set({ fixtures: { [ROOMS]: { body: [room] } } });
    await callTool(server, token, 'get_room_state');
    const { result } = (
      await callTool(server, token, 'set_room_temperature', { roomId: 1, temperatureCelsius: 20.5 })
    ).body;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toHaveProperty('previous');
    expect(result.structuredContent).toHaveProperty('undo');
    const { writes, requests } = await fake.read();
    expect(writes).toEqual([
      {
        method: 'POST',
        host: 'hops',
        path: `/homes/${HOME_ID}/rooms/1/manualControl`,
        body: {
          setting: { power: 'ON', isBoost: false, temperature: { value: 20.5 } },
          termination: { type: 'NEXT_TIME_BLOCK' },
        },
      },
    ]);

    await callTool(server, token, 'get_room_state');
    const after = (await fake.read()).requests;
    expect(after).toHaveLength(requests.length + 1);
    await expectNoSecrets(server, secrets);
  });

  it('is never retried', async () => {
    const { token } = await account();
    const path = `/homes/${HOME_ID}/rooms/1/manualControl`;
    await fake.set({
      fixtures: { [ROOMS]: { body: [room] }, [`POST hops ${path}`]: { status: 503 } },
    });
    const args = { roomId: 1, temperatureCelsius: 20.5 };
    const { result } = (await callTool(server, token, 'set_room_temperature', args)).body;
    expect(result.isError).toBe(true);
    expect((await fake.read()).writes).toHaveLength(1);
  });
});
