import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { TokenSealer } from '../../src/oauth/sealer.js';
import { createLogger } from '../../src/util/logger.js';
import { EMAIL, fakeTado, HOME_ID } from '../fakeTado.js';
import { ACCESS_TOKEN, audits, expectNoSecrets } from '../tools/harness.js';

/** The whole app over HTTP, with an access token already issued. */
function setup() {
  const lines: string[] = [];
  const tado = fakeTado();
  tado.state.validAccessTokens.add(ACCESS_TOKEN);
  const config = loadConfig({
    PUBLIC_URL: 'https://mcp.example.com',
    OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
    SIGNIN_PASSPHRASE: 'correct horse battery staple',
  });
  const app = createApp(config, {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    fetch: tado.fetch,
  });
  const token = new TokenSealer(config.oauth.tokenKey).seal('access', {
    cid: 'test-client',
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: EMAIL,
    at: ACCESS_TOKEN,
    h: [{ i: HOME_ID, n: 'Home', tz: 'Europe/London' }],
  });
  const post = (body: object, headers: Record<string, string> = {}) =>
    request(app)
      .post('/mcp')
      .set({
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...headers,
      })
      .send(body);
  return { app, token, lines, post };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

describe('MCP over HTTP: 2025 protocol versions', () => {
  it.each(['2025-11-25', '2025-06-18', '2025-03-26'])('initializes %s with JSON', async (v) => {
    const { post } = setup();
    const res = await post(
      rpc('initialize', {
        protocolVersion: v,
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['mcp-session-id']).toBeUndefined();
    expect(res.body.result.protocolVersion).toBe(v);
    expect(res.body.result.serverInfo.name).toBe('tado-mcp');
    expect(res.body.result.instructions).toContain('list_homes');
  });

  it('acknowledges the initialized notification', async () => {
    const { post } = setup();
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  });

  it('lists every tool with a described object schema', async () => {
    const { post } = setup();
    const res = await post(rpc('tools/list'));
    const tools = res.body.result.tools as {
      name: string;
      inputSchema: { type: string; properties?: Record<string, { description?: string }> };
    }[];
    expect(tools).toHaveLength(38);
    for (const { name, inputSchema } of tools) {
      expect(inputSchema.type, name).toBe('object');
      for (const [field, schema] of Object.entries(inputSchema.properties ?? {})) {
        expect(schema.description, `${name}.${field}`).toBeTruthy();
      }
    }
  });

  it('calls a tool, answers JSON and audits it without secrets', async () => {
    const { post, lines, token } = setup();
    const res = await post(rpc('tools/call', { name: 'list_homes', arguments: {} }));
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.result.structuredContent.homes).toHaveLength(1);
    expect(audits(lines)).toMatchObject([{ tool: 'list_homes', outcome: 'ok' }]);
    expectNoSecrets(lines, [token]);
  });

  it('reports bad arguments as a tool error and an unknown tool as a protocol error', async () => {
    const { post } = setup();
    const invalid = await post(
      rpc('tools/call', { name: 'get_room_state', arguments: { roomId: 'x' } }),
    );
    expect(invalid.body.result.isError).toBe(true);
    const unknown = await post(rpc('tools/call', { name: 'nope', arguments: {} }));
    expect(unknown.body.error.code).toBe(-32602);
  });

  it('has no stream to open or session to end', async () => {
    const { app, token } = setup();
    for (const method of ['get', 'delete'] as const) {
      const res = await request(app)[method]('/mcp').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });

  it('refuses bodies that are not JSON', async () => {
    const { post } = setup();
    const res = await post('{' as unknown as object, { 'Content-Type': 'application/json' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32700);
  });
});
