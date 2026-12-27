import { randomUUID } from 'node:crypto';
import { TokenSealer } from '../../src/oauth/sealer.js';
import { fake } from './fake.js';
import { ip, type Server } from './server.js';
import { TEST_KEY } from './testKey.js';

export const MODERN = '2026-07-28';
export const HOME_ID = 1234;
export const sealer = new TokenSealer(Buffer.from(TEST_KEY, 'base64'));
export const seconds = () => Math.floor(Date.now() / 1000);

export const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

/** A 2026-07-28 request, which describes itself instead of relying on a handshake. */
export const modern = (method: string, params: Record<string, unknown> = {}, version = MODERN) =>
  rpc(method, {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'parity', version: '0.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  });

export const modernHeaders = (method: string, name?: string, version = MODERN) => ({
  'MCP-Protocol-Version': version,
  'Mcp-Method': method,
  ...(name === undefined ? {} : { 'Mcp-Name': name }),
});

export interface Account {
  email: string;
  /** tado's own access token, sealed inside `token`. */
  tadoToken: string;
  token: string;
  /** The client the token names, unique to this account: finds its lines in the log. */
  clientId: string;
  secrets: string[];
}

/**
 * A new signed-in tado account, with an access token sealed here rather than by the server. Every
 * account has its own cache, quota and call limits, so tests can't affect each other.
 */
export async function account(payload: Record<string, unknown> = {}): Promise<Account> {
  const unique = randomUUID();
  const email = `${unique}@example.com`;
  const clientId = `client-${unique}`;
  const tadoToken = `tado-access-${unique}`;
  await fake.reset({ email });
  await fake.set({ validAccessTokens: [tadoToken] });
  const token = sealer.seal('access', {
    cid: clientId,
    n: 'Parity',
    exp: seconds() + 600,
    sub: email,
    at: tadoToken,
    h: [{ i: HOME_ID, n: 'Home', tz: 'Europe/London' }],
    ...payload,
  });
  return { email, tadoToken, token, clientId, secrets: [email, tadoToken, token] };
}

export function post(
  server: Server,
  token: string | undefined,
  body: string | object,
  headers: Record<string, string> = {},
) {
  const call = server
    .http()
    .post('/mcp')
    .set({
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'X-Forwarded-For': ip(),
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
    });
  return call.send(body);
}

export const callTool = (
  server: Server,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) => post(server, token, rpc('tools/call', { name, arguments: args }));

/** No log line may ever contain any of these. */
export async function expectNoSecrets(server: Server, secrets: string[]): Promise<void> {
  const log = (await server.logs()).join('\n');
  // Name the position, not the value: this message ends up in CI logs.
  secrets.forEach((secret, index) => {
    if (secret === '' || log.includes(secret)) throw new Error(`the log contains secret ${index}`);
  });
}
