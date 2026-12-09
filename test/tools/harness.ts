import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { TadoApi } from '../../src/tado/api.js';
import { TadoCache } from '../../src/tado/cache.js';
import { QuotaTracker } from '../../src/tado/quota.js';
import { type Home, TadoSession } from '../../src/tado/session.js';
import { defaultToolModules, type ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { EMAIL, fakeTado, HOME_ID } from '../fakeTado.js';

export const ACCESS_TOKEN = 'tado-access-test';
export const HOME: Home = { id: HOME_ID, name: 'Home', timeZone: 'Europe/London' };

/**
 * An MCP client connected in memory to a server with every tool (or `modules`), over the fake
 * tado. Set `tado.state.fixtures` for the endpoints a tool calls. One cache, quota tracker and
 * clock are shared across `call`s, as in the real server.
 */
export async function connect(
  options: { homes?: Home[]; modules?: readonly ToolModule[]; now?: number } = {},
) {
  const tado = fakeTado();
  tado.state.validAccessTokens.add(ACCESS_TOKEN);
  const clock = { now: options.now ?? Date.parse('2026-12-09T12:00:00Z') };
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const quota = new QuotaTracker({ now: () => clock.now });
  const cache = new TadoCache({ now: () => clock.now });
  const session = new TadoSession(EMAIL, ACCESS_TOKEN, options.homes ?? [HOME]);
  const context: ToolContext = {
    session,
    tado: new TadoApi({
      fetch: tado.fetch,
      accessToken: ACCESS_TOKEN,
      account: session.accountKey,
      quota,
      logger,
    }),
    cache,
    quota,
    logger,
    client: { auth: 'oauth', id: 'test-client', name: 'Test' },
  };
  const server = createMcpServer(context, options.modules ?? defaultToolModules);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });

  return { client, call, tado, clock, lines, quota, cache, session };
}

export const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');

/** Things no log line may ever contain. */
export const SECRETS = [EMAIL, ACCESS_TOKEN];

export function expectNoSecrets(lines: string[], extra: string[] = []): void {
  // Drop each line's timestamp: "12:00:07.84..." would otherwise match a temperature like 7.84.
  const log = lines.map((line) => line.replace(/"time":"[^"]*",?/, '')).join('\n');
  for (const secret of [...SECRETS, ...extra]) {
    if (log.includes(secret)) throw new Error(`log contains ${secret}`);
  }
}
