/**
 * The unit tests' fake tado (test/fakeTado.ts) as a real HTTPS server, run in a container that
 * answers to tado's host names. A plain HTTP port lets the suite read and set its state.
 *
 * Runs on Node alone: the suite compiles this file and fakeTado.ts, and mounts the result.
 */
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { fakeTado, type FakeTadoOptions } from '../../test/fakeTado.js';
import type { FakeReset, FakeSet, FakeState } from './protocol.js';

const [certFile, keyFile] = process.argv.slice(2);
if (certFile === undefined || keyFile === undefined) throw new Error('usage: server <cert> <key>');

let tado = fakeTado();

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function reset(options: FakeReset): void {
  const { interval, ...account } = options;
  const { deviceStarts, issued } = tado.state;
  tado = fakeTado(account satisfies FakeTadoOptions);
  // Keep numbering device codes and tokens: the server remembers finished ones between tests.
  tado.state.deviceStarts = deviceStarts;
  tado.state.issued = issued;
  tado.state.interval = interval ?? 1;
}

function set({ fixtures, validAccessTokens, validRefreshTokens, ...rest }: FakeSet): void {
  Object.assign(tado.state, rest);
  for (const token of validAccessTokens ?? []) tado.state.validAccessTokens.add(token);
  for (const token of validRefreshTokens ?? []) tado.state.validRefreshTokens.add(token);
  for (const [key, { status, body, headers }] of Object.entries(fixtures ?? {})) {
    // A Response can be read once, so make a new one for each request.
    const answer = () => new Response(JSON.stringify(body ?? {}), { status, headers });
    tado.state.fixtures.set(key, status === undefined ? body : answer);
  }
}

function read(): FakeState {
  const { deviceStarts, devicePolls, refreshes, apiCalls, requests, writes } = tado.state;
  return { deviceStarts, devicePolls, refreshes, apiCalls, requests, writes };
}

createHttpServer((req, res) => {
  void (async () => {
    const body = await bodyOf(req);
    if (req.method === 'POST' && req.url === '/reset') reset(JSON.parse(body) as FakeReset);
    if (req.method === 'POST' && req.url === '/set') set(JSON.parse(body) as FakeSet);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(read()));
  })();
}).listen(8080);

createHttpsServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, (req, res) => {
  void (async () => {
    const body = await bodyOf(req);
    try {
      const answer = await tado.fetch(`https://${req.headers.host ?? ''}${req.url ?? '/'}`, {
        method: req.method,
        headers: { Authorization: req.headers.authorization ?? '' },
        body: body === '' ? undefined : body,
      });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(await answer.text());
    } catch {
      // Not an address the real server would call.
      res.writeHead(421).end();
    }
  })();
}).listen(443);

process.on('SIGTERM', () => process.exit(0));
