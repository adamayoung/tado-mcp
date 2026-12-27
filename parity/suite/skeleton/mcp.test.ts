import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explicitCapabilities, goldenServer, type GoldenTool } from '../../support/golden.js';
import {
  account,
  callTool,
  expectNoSecrets,
  MODERN,
  modern,
  modernHeaders,
  post,
  rpc,
} from '../../support/mcp.js';
import { Server } from '../../support/server.js';

const golden = goldenServer();
const HOMES = { homes: [{ homeId: 1234, name: 'Home', timeZone: 'Europe/London' }] };

let server: Server;
beforeAll(async () => {
  server = await Server.start();
});
afterAll(() => server.remove());

/** Every tool the server has is exactly the golden one. The `tools` scope checks none is missing. */
function expectGolden(tools: GoldenTool[]) {
  const names = tools.map(({ name }) => name);
  expect(names).toEqual(expect.arrayContaining(['list_homes', 'get_api_usage']));
  expect(new Set(names).size).toBe(names.length);
  for (const tool of tools) {
    expect(tool, tool.name).toEqual(golden.tools.find(({ name }) => name === tool.name));
  }
}

describe('2025 protocol versions', () => {
  it.each(['2025-11-25', '2025-06-18', '2025-03-26'])('initializes %s with JSON', async (v) => {
    const { token } = await account();
    const params = {
      protocolVersion: v,
      capabilities: {},
      clientInfo: { name: 'parity', version: '0.0.0' },
    };
    const res = await post(server, token, rpc('initialize', params));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['mcp-session-id']).toBeUndefined();
    expect(res.body.result).toMatchObject({
      protocolVersion: v,
      serverInfo: { name: golden.name },
      instructions: golden.instructions,
    });
    expect(explicitCapabilities(res.body.result.capabilities)).toEqual(golden.capabilities);
  });

  it('acknowledges the initialized notification', async () => {
    const { token } = await account();
    const body = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const res = await post(server, token, body);
    expect(res.status).toBe(202);
    expect(res.text).toBe('');
  });

  it('needs no handshake: each request stands alone', async () => {
    const { token } = await account();
    expect((await post(server, token, rpc('ping'))).body.result).toEqual({});
    expectGolden((await post(server, token, rpc('tools/list'))).body.result.tools);
  });

  it('answers an unknown method or tool with a protocol error', async () => {
    const { token } = await account();
    expect((await post(server, token, rpc('nope'))).body.error.code).toBe(-32601);
    expect((await callTool(server, token, 'nope')).body.error.code).toBe(-32602);
  });

  it('has no stream to open or session to end', async () => {
    const { token } = await account();
    for (const method of ['get', 'delete'] as const) {
      const res = await server.http()[method]('/mcp').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('POST');
      expect(res.body.error.code).toBe(-32000);
    }
  });

  it('refuses bodies that are not JSON, or too large', async () => {
    const { token } = await account();
    const broken = await post(server, token, '{');
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe(-32700);
    const large = await post(server, token, rpc('ping', { filler: 'x'.repeat(1_100_000) }));
    expect(large.status).toBe(413);
  });

  it.each(['a b', 'x@mcp.example.com', 'a:99999'])(
    'refuses the malformed Host %j without logging it',
    async (Host) => {
      const { token } = await account();
      const res = await post(server, token, rpc('ping'), { Host });
      expect(res.status).toBe(400);
      await expectNoSecrets(server, [Host]);
    },
  );
});

describe('Protocol 2026-07-28', () => {
  it('describes itself and lists the same tools', async () => {
    const { token } = await account();
    const discover = await post(
      server,
      token,
      modern('server/discover'),
      modernHeaders('server/discover'),
    );
    expect(discover.status).toBe(200);
    expect(discover.body.result).toMatchObject({
      supportedVersions: expect.arrayContaining([MODERN]) as string[],
      instructions: golden.instructions,
      resultType: 'complete',
    });
    expect(explicitCapabilities(discover.body.result.capabilities)).toEqual(golden.capabilities);
    const list = await post(server, token, modern('tools/list'), modernHeaders('tools/list'));
    expect(list.headers['content-type']).toMatch(/^application\/json/);
    expectGolden(list.body.result.tools);
  });

  it('ends or refuses a subscription at once', async () => {
    // Nothing ever changes, so a held-open stream would only outlive the token. The TypeScript
    // server completes it; the Swift SDK can only be told to refuse (400).
    const { token } = await account();
    const body = modern('subscriptions/listen', { notifications: { toolsListChanged: true } });
    const res = await post(server, token, body, modernHeaders('subscriptions/listen')).timeout(
      5_000,
    );
    if (res.status === 200) expect(res.text).toContain('"resultType":"complete"');
    else expect(res.status).toBe(400);
  });

  it('refuses headers that contradict the body, without logging them', async () => {
    const { token } = await account();
    const body = modern('tools/call', { name: 'list_homes', arguments: {} });
    const res = await post(server, token, body, modernHeaders('tools/call', 'private-value'));
    expect(res.status).toBe(400);
    await expectNoSecrets(server, ['private-value']);
  });

  it('refuses a version it does not know, naming the ones it does', async () => {
    const { token } = await account();
    const version = '2099-01-01';
    const headers = modernHeaders('tools/list', undefined, version);
    const res = await post(server, token, modern('tools/list', {}, version), headers);
    expect(res.status).toBe(400);
    expect(res.body.error.data.supported).toContain(MODERN);
  });
});

describe('The MCP SDK client', () => {
  it.each([
    ['auto', MODERN],
    [{ pin: MODERN }, MODERN],
    ['legacy', '2025-11-25'],
  ] as const)('works when it negotiates %j', async (mode, version) => {
    const { token } = await account();
    const client = new Client(
      { name: 'parity', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    const requestInit = { headers: { Authorization: `Bearer ${token}` } };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit }),
    );
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(version);
      expect(client.getInstructions()).toBe(golden.instructions);
      const result = await client.callTool({ name: 'list_homes', arguments: {} });
      expect(result.structuredContent).toEqual(HOMES);
    } finally {
      await client.close();
    }
  });
});

describe('Tool calls', () => {
  it('answer with structured content and the same JSON as text', async () => {
    const { token } = await account();
    const { result } = (await callTool(server, token, 'list_homes')).body;
    expect(result.structuredContent).toEqual(HOMES);
    expect(JSON.parse(result.content[0].text as string)).toEqual(HOMES);
  });

  it('say so when the quota is not known yet', async () => {
    const { token } = await account();
    const { result } = (await callTool(server, token, 'get_api_usage')).body;
    expect(result.structuredContent).toMatchObject({ known: false });
  });

  it('are audited once each, without secrets', async () => {
    const { token, clientId, secrets } = await account();
    await callTool(server, token, 'list_homes');
    expect(await server.audits(clientId, 1)).toEqual([
      expect.objectContaining({
        level: 'info',
        audit: 'tool_call',
        tool: 'list_homes',
        outcome: 'ok',
        ms: expect.any(Number) as number,
        client: { auth: 'oauth', id: clientId, name: 'Parity' },
        details: { homes: 1, tadoCalls: 0 },
      }),
    ]);
    await expectNoSecrets(server, secrets);
  });
});

describe('Tool call limits', () => {
  it('apply per account', async () => {
    const strict = await Server.start({ READ_CALLS_PER_MINUTE: '2' });
    try {
      const [a, b] = [await account(), await account()];
      for (let call = 0; call < 2; call += 1) {
        const ok = await callTool(strict, a.token, 'list_homes');
        expect(ok.body.result.isError).toBeUndefined();
      }
      const refused = await callTool(strict, a.token, 'list_homes');
      expect(refused.status).toBe(200);
      expect(refused.body.result.isError).toBe(true);
      expect((await strict.audits(a.clientId, 3))[2]).toMatchObject({
        outcome: 'error',
        errorClass: 'rate_limited',
      });
      const other = await callTool(strict, b.token, 'list_homes');
      expect(other.body.result.isError).toBeUndefined();
    } finally {
      await strict.remove();
    }
  });
});
