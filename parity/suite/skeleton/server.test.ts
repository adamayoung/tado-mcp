import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { account, callTool, expectNoSecrets, post, rpc, seconds } from '../../support/mcp.js';
import { goldenTokens } from '../../support/golden.js';
import { ip, Server } from '../../support/server.js';
import { BASE } from '../../support/testKey.js';

const METADATA = `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`;

describe('The server', () => {
  let server: Server;
  beforeAll(async () => {
    server = await Server.start();
  });
  afterAll(() => server.remove());

  it('answers /healthz', async () => {
    const res = await server.http().get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', version: expect.any(String) as string });
  });

  it('answers 404 as JSON elsewhere', async () => {
    const res = await server.http().get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });

  it('logs requests as JSON lines, without query strings', async () => {
    const address = ip();
    await server.http().get('/nope?private=value').set('X-Forwarded-For', address);
    // App Service sends `ip:port`, and only the last hop is to be believed.
    await server.http().get('/nope').set('X-Forwarded-For', `1.2.3.4, ${address}`);
    const lines = (await server.logs()).filter((line) => line.includes(address));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) as string,
        level: 'info',
        msg: 'request',
        method: 'GET',
        path: '/nope',
        status: 404,
        ms: expect.any(Number) as number,
        ip: address,
      });
    }
    expect((await server.logs()).join('\n')).not.toContain('private');
  });

  it('stops cleanly when asked', async () => {
    const other = await Server.start();
    try {
      expect(await other.stop()).toBe(0);
    } finally {
      await other.remove();
    }
  });
});

describe('The bearer check on /mcp', () => {
  let server: Server;
  beforeAll(async () => {
    server = await Server.start({ ALLOWED_USERS: 'Someone@Example.com, user@example.com' });
  });
  afterAll(() => server.remove());

  it('points a caller with no token at the resource metadata', async () => {
    const res = await post(server, undefined, rpc('initialize'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer ${METADATA}`);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Authentication required' },
      id: null,
    });
  });

  it('refuses Basic auth', async () => {
    const basic = `Basic ${Buffer.from('user@example.com:pw').toString('base64')}`;
    const res = await post(server, undefined, rpc('initialize'), { Authorization: basic });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer ${METADATA}`);
  });

  it('checks the token before reading the body', async () => {
    expect((await post(server, undefined, '{')).status).toBe(401);
  });

  it.each(goldenTokens().valid.filter(({ kind }) => kind === 'access'))(
    'golden token: $name',
    async ({ token, payload }) => {
      const res = await callTool(server, token, 'list_homes');
      if ((payload.exp as number) <= seconds()) {
        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toBe(`Bearer error="invalid_token", ${METADATA}`);
        return;
      }
      expect(res.status).toBe(200);
      const homes = payload.h as { i: number; n: string; tz: string }[];
      expect(res.body.result.structuredContent).toEqual({
        homes: homes.map(({ i, n, tz }) => ({ homeId: i, name: n, timeZone: tz })),
      });
    },
  );

  it.each(goldenTokens().invalid.filter(({ kind }) => kind === 'access'))(
    'refuses: $name',
    async ({ token }) => {
      expect((await callTool(server, token, 'list_homes')).status).toBe(401);
    },
  );

  it('refuses a sealed token whose contents are not a session', async () => {
    for (const payload of [{ sub: undefined }, { at: '' }, { h: 'none' }, { exp: 'soon' }]) {
      const { token } = await account({ sub: 'user@example.com', ...payload });
      expect((await callTool(server, token, 'list_homes')).status).toBe(401);
    }
  });

  it('answers 403 to an account that is not on ALLOWED_USERS, whatever its case', async () => {
    const refused = await account();
    const res = await callTool(server, refused.token, 'list_homes');
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({
      code: -32003,
      message: 'This account is not allowed on this server',
    });
    const allowed = await account({ sub: 'SOMEONE@example.com' });
    expect((await callTool(server, allowed.token, 'list_homes')).status).toBe(200);
    await expectNoSecrets(server, [...refused.secrets, ...allowed.secrets, 'omeone@', 'OMEONE@']);
  });
});
