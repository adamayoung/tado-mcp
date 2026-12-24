import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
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
  return { app, token, lines, post, tado };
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

  it.each(['a b', 'x@mcp.example.com', 'a:99999'])(
    'refuses the malformed Host %j without logging the URL',
    async (host) => {
      const { app, token, lines } = setup();
      const res = await request(app)
        .post('/mcp?private=value')
        .set({ Host: host, Authorization: `Bearer ${token}` })
        .send(rpc('ping'));
      expect(res.status).toBe(400);
      expect(lines.join('\n')).toContain('mcp request unreadable');
      expect(lines.join('\n')).not.toContain('private');
      expect(lines.join('\n')).not.toContain(host);
    },
  );

  it('refuses bodies that are not JSON', async () => {
    const { post } = setup();
    const res = await post('{' as unknown as object, { 'Content-Type': 'application/json' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32700);
  });
});

describe('MCP over HTTP: protocol 2026-07-28', () => {
  const VERSION = '2026-07-28';
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A real SDK client, over a real socket. Collects each response's content type. */
  async function connect(mode: 'auto' | 'legacy' | { pin: string }) {
    const s = setup();
    const server = s.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const types: (string | null)[] = [];
    const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
    const { port } = server.address() as AddressInfo;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${s.token}` } },
        fetch: async (url, init) => {
          const res = await fetch(url, init);
          if (init?.method === 'POST' && res.status === 200) {
            types.push(res.headers.get('content-type'));
          }
          return res;
        },
      }),
    );
    cleanups.push(() => client.close());
    return { ...s, client, types };
  }

  const modern = (method: string, params: Record<string, unknown> = {}) =>
    rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    });
  const headers = (method: string, name?: string) => ({
    'MCP-Protocol-Version': VERSION,
    'Mcp-Method': method,
    ...(name === undefined ? {} : { 'Mcp-Name': name }),
  });

  it.each([
    ['auto', VERSION],
    [{ pin: VERSION }, VERSION],
    ['legacy', '2025-11-25'],
  ] as const)('serves a client that negotiates %j', async (mode, version) => {
    const { client, types, lines, token } = await connect(mode);
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    expect(client.getInstructions()).toContain('list_homes');
    expect((await client.listTools()).tools).toHaveLength(38);
    const result = await client.callTool({ name: 'list_homes', arguments: {} });
    expect(result.structuredContent).toMatchObject({ homes: [{ name: 'Home' }] });
    expect(types.length).toBeGreaterThan(0);
    for (const type of types) expect(type).toMatch(/^application\/json/);
    expect(audits(lines)).toMatchObject([
      { tool: 'list_homes', outcome: 'ok', client: { id: 'test-client' } },
    ]);
    expectNoSecrets(lines, [token]);
  });

  it('ends a subscription at once: the tool list never changes', async () => {
    const { post } = setup();
    const res = await post(
      modern('subscriptions/listen', { notifications: { toolsListChanged: true } }),
      headers('subscriptions/listen'),
    );
    expect(res.status).toBe(200);
    expect(res.text).toContain('"resultType":"complete"');
  });

  it('needs a token, whatever the version', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/mcp')
      .set(headers('server/discover'))
      .send(modern('server/discover'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
  });

  it('refuses mismatched headers without logging their values', async () => {
    const { post, lines } = setup();
    const res = await post(
      modern('tools/call', { name: 'list_homes', arguments: {} }),
      headers('tools/call', 'private-value'),
    );
    expect(res.status).toBe(400);
    expect(audits(lines)).toHaveLength(0);
    expect(lines.join('\n')).toContain('mcp request refused');
    expect(lines.join('\n')).not.toContain('private-value');
  });

  it('refuses a protocol version it does not know', async () => {
    const { post } = setup();
    const body = modern('tools/list');
    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] =
      '2099-01-01';
    const res = await post(body, {
      ...headers('tools/list'),
      'MCP-Protocol-Version': '2099-01-01',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.data.supported).toContain(VERSION);
  });
});
