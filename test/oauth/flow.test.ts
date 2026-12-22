import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/util/logger.js';
import { EMAIL, fakeTado, type FakeTadoOptions, HOME_ID } from '../fakeTado.js';

const BASE = 'https://mcp.example.com';
const RESOURCE = `${BASE}/mcp`;
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const PASSPHRASE = 'correct horse battery staple';
const KEY = randomBytes(32).toString('base64');
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };

function setup(env: NodeJS.ProcessEnv = {}, tadoOptions: FakeTadoOptions = {}) {
  const lines: string[] = [];
  const clock = { now: Date.parse('2026-12-09T12:00:00Z') };
  const tado = fakeTado(tadoOptions);
  const app = createApp(
    loadConfig({
      PUBLIC_URL: BASE,
      OAUTH_TOKEN_KEY: KEY,
      SIGNIN_PASSPHRASE: PASSPHRASE,
      AUTH_FAILURE_LIMIT: '3',
      ...env,
    }),
    {
      logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
      fetch: tado.fetch,
      now: () => clock.now,
    },
  );
  return { app, lines, clock, tado };
}

type Setup = ReturnType<typeof setup>;
type App = Setup['app'];

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(app: App, redirectUris = [CLAUDE]) {
  return request(app).post('/register').send({
    redirect_uris: redirectUris,
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
  });
}

function authorizeQuery(clientId: string, challenge: string) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
  };
}

function hidden(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`no ${name} field`);
  return value;
}

/** Register, authorize and enter the passphrase: the approve page. */
async function start(s: Setup, passphrase = PASSPHRASE) {
  const client = (await register(s.app)).body.client_id as string;
  const { verifier, challenge } = pkce();
  const page = await request(s.app).get('/authorize').query(authorizeQuery(client, challenge));
  const login = await request(s.app)
    .post('/login')
    .type('form')
    .send({ request: hidden(page.text, 'request'), passphrase });
  return { client, verifier, page, login };
}

/** The whole sign-in, approved in tado: returns the redirect to the client. */
async function signIn(s: Setup) {
  const started = await start(s);
  s.tado.state.device = 'approved';
  const poll = await request(s.app)
    .post('/login/poll')
    .type('form')
    .send({ device: hidden(started.login.text, 'device') });
  return { ...started, poll };
}

async function tokens(s: Setup) {
  const { client, verifier, poll } = await signIn(s);
  const code = new URL(poll.body.redirect as string).searchParams.get('code');
  const res = await request(s.app).post('/token').type('form').send({
    grant_type: 'authorization_code',
    client_id: client,
    code,
    code_verifier: verifier,
    redirect_uri: CLAUDE,
    resource: RESOURCE,
  });
  return { client, code, res };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

function callTool(app: App, token: string, name: string) {
  return request(app)
    .post('/mcp')
    .set(MCP_HEADERS)
    .set('Authorization', `Bearer ${token}`)
    .send(rpc('tools/call', { name, arguments: {} }));
}

function refresh(app: App, client: string, refreshToken: string) {
  return request(app).post('/token').type('form').send({
    grant_type: 'refresh_token',
    client_id: client,
    refresh_token: refreshToken,
  });
}

describe('OAuth discovery and registration', () => {
  it('challenges /mcp with a Bearer pointer to the protected resource metadata', async () => {
    const { app } = setup();
    const res = await request(app).post('/mcp').set(MCP_HEADERS).send(rpc('initialize'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('refuses Basic auth: tado tokens rotate, so only OAuth works', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', `Basic ${Buffer.from('me@example.com:pw').toString('base64')}`)
      .send(rpc('initialize'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('serves RFC 8414 metadata with S256 PKCE, public clients and RFC 9207 iss', async () => {
    const { app } = setup();
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      issuer: `${BASE}/`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      authorization_response_iss_parameter_supported: true,
    });
    const resource = await request(app).get('/.well-known/oauth-protected-resource/mcp');
    expect(resource.body.resource).toBe(RESOURCE);
  });

  it("registers Claude's callback and loopback, refuses anything else", async () => {
    const { app } = setup({ OAUTH_REDIRECT_URIS: 'https://app.example.com/cb' });
    expect((await register(app, [CLAUDE, 'http://localhost:3118/callback'])).status).toBe(201);
    expect((await register(app, ['https://app.example.com/cb'])).status).toBe(201);
    for (const uri of ['https://evil.example.com/callback', 'http://localhost.evil.com/cb']) {
      expect((await register(app, [uri])).status, uri).toBe(400);
    }
  });
});

describe('Sign-in', () => {
  it('asks for the passphrase first, on a page that cannot be framed', async () => {
    const s = setup();
    const { page } = await start(s);
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="passphrase"');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
  });

  it('refuses a wrong passphrase without asking tado, and rate limits', async () => {
    const s = setup();
    const first = await start(s, 'wrong passphrase!!');
    expect(first.login.status).toBe(401);
    expect(first.login.text).toContain('passphrase isn');
    await start(s, 'wrong passphrase!!');
    await start(s, 'wrong passphrase!!');
    const blocked = await start(s);
    expect(blocked.login.status).toBe(429);
    expect(s.tado.state.deviceStarts).toBe(0);
  });

  it('shows the tado code and an approve link with the client id', async () => {
    const s = setup();
    const { login } = await start(s);
    expect(login.status).toBe(200);
    expect(login.text).toContain('ABC123');
    expect(login.text).toContain(
      'https://login.tado.com/oauth2/device?user_code=ABC123&amp;client_id=1bb50063-6b0c-4d11-bd99-387f4a91cc46',
    );
    expect(login.headers['content-security-policy']).toMatch(/script-src 'nonce-[^']+'/);
    expect(login.text).not.toContain('device-code-1');
  });

  it('lets apps that open tado in place of the page approve elsewhere', async () => {
    const s = setup();
    const { login } = await start(s);
    // In-app sign-in windows (e.g. a phone app) have no tabs: the page says how to approve in
    // another browser, offers to copy the link, and checks again as soon as it's shown again.
    expect(login.text).toContain('<strong>login.tado.com/oauth2/device</strong>');
    expect(login.text).toContain('id="copy"');
    expect(login.text).toContain("addEventListener('visibilitychange'");
    expect(login.text).toContain("addEventListener('pageshow'");
  });

  it('waits while pending, honouring the interval, then redirects with code, state and iss', async () => {
    const s = setup();
    const { login } = await start(s);
    const device = hidden(login.text, 'device');
    const pending = await request(s.app).post('/login/poll').type('form').send({ device });
    expect(pending.body).toEqual({ status: 'pending', interval: 5 });
    expect(s.tado.state.devicePolls).toBe(1);

    // Too soon: no second call to tado.
    s.tado.state.device = 'approved';
    expect(
      (await request(s.app).post('/login/poll').type('form').send({ device })).body.status,
    ).toBe('pending');
    expect(s.tado.state.devicePolls).toBe(1);

    s.clock.now += 5_000;
    const done = await request(s.app).post('/login/poll').type('form').send({ device });
    expect(done.body.status).toBe('done');
    const location = new URL(done.body.redirect as string);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(location.href).not.toContain('tado-access');
  });

  it('works without the script, through the "I\'ve approved it" button', async () => {
    const s = setup();
    const { login } = await start(s);
    const device = hidden(login.text, 'device');
    const early = await request(s.app).post('/login/complete').type('form').send({ device });
    expect(early.status).toBe(200);
    expect(early.text).toContain('hasn');
    s.clock.now += 5_000;
    s.tado.state.device = 'approved';
    const done = await request(s.app).post('/login/complete').type('form').send({ device });
    expect(done.status).toBe(303);
    expect(done.headers.location).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  });

  it('uses URLs that work from every path the pages are served at', async () => {
    const s = setup();
    const { page, login } = await start(s);
    const early = await request(s.app)
      .post('/login/complete')
      .type('form')
      .send({ device: hidden(login.text, 'device') });
    const urls = (path: string, html: string) =>
      [...html.matchAll(/(?:action="|fetch\(')([^"']+)/g)].map(
        (match) => new URL(match[1] ?? '', `${BASE}${path}`).pathname,
      );
    expect(urls('/authorize', page.text)).toEqual(['/login']);
    expect(urls('/login', login.text)).toEqual(['/login/complete', '/login/poll']);
    expect(urls('/login/complete', early.text)).toEqual(['/login/complete', '/login/poll']);
  });

  it('gives an approved sign-in again when the answer was lost, for one exchange only', async () => {
    const s = setup();
    // As if this answer never reached the browser.
    const { client, verifier, login, poll } = await signIn(s);
    const device = hidden(login.text, 'device');
    const exchange = (redirect: string) =>
      request(s.app)
        .post('/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: client,
          code: new URL(redirect).searchParams.get('code'),
          code_verifier: verifier,
          redirect_uri: CLAUDE,
        });

    // Later than the lost code lasts, e.g. a phone app coming back from the background.
    s.clock.now += 120_000;
    const again = await request(s.app).post('/login/poll').type('form').send({ device });
    expect(again.body.status).toBe('done');
    expect(s.tado.state.devicePolls).toBe(1);
    expect((await exchange(poll.body.redirect as string)).status).toBe(400);
    const res = await exchange(again.body.redirect as string);
    expect(res.status).toBe(200);
    // Still counted from when tado issued its token.
    expect(res.body.expires_in).toBe(599 - 60 - 120);

    // Another code for the same sign-in is no use once one has been exchanged.
    s.clock.now += 120_000;
    const button = await request(s.app).post('/login/complete').type('form').send({ device });
    expect(button.status).toBe(303);
    expect((await exchange(button.headers.location as string)).status).toBe(400);

    // And it's forgotten after 5 minutes.
    s.clock.now += 61_000;
    const late = await request(s.app).post('/login/poll').type('form').send({ device });
    expect(late.body.status).toBe('failed');
  });

  it('gives racing checks the same approved sign-in', async () => {
    const s = setup();
    const device = hidden((await start(s)).login.text, 'device');
    s.tado.state.device = 'approved';
    s.tado.state.meDelayMs = 50;
    const [poll, button] = await Promise.all([
      request(s.app).post('/login/poll').type('form').send({ device }),
      request(s.app).post('/login/complete').type('form').send({ device }),
    ]);
    expect(poll.body.status).toBe('done');
    expect(button.status).toBe(303);
    expect(s.tado.state.devicePolls).toBe(1);
  });

  it("doesn't let one account's used-up quota block another account's sign-in", async () => {
    const s = setup();
    s.tado.state.quotaUsedUp = true;
    expect((await signIn(s)).poll.status).toBe(502);
    s.tado.state.quotaUsedUp = false;
    expect((await signIn(s)).poll.body.status).toBe('done');
  });

  it('enforces ALLOWED_USERS with the same message as a declined sign-in', async () => {
    const refused = setup({ ALLOWED_USERS: 'someone@example.com' });
    const { poll } = await signIn(refused);
    expect(poll.status).toBe(403);
    const declined = setup();
    const started = await start(declined);
    declined.tado.state.device = 'denied';
    const denied = await request(declined.app)
      .post('/login/poll')
      .type('form')
      .send({ device: hidden(started.login.text, 'device') });
    expect(denied.body).toEqual(poll.body);

    const allowed = setup({ ALLOWED_USERS: EMAIL.toUpperCase() });
    expect((await signIn(allowed)).poll.body.status).toBe('done');
  });

  it('refuses an account with no tado X home', async () => {
    const s = setup({}, { homes: { [HOME_ID]: 'PRE_LINE_X' } });
    const { poll } = await signIn(s);
    expect(poll.status).toBe(400);
    expect(poll.body.message).toContain('tado X');
  });

  it('refuses a forged or expired device sign-in', async () => {
    const s = setup();
    const forged = await request(s.app).post('/login/poll').type('form').send({ device: 'abc' });
    expect(forged.status).toBe(400);
    const { login } = await start(s);
    s.clock.now += 301_000;
    const late = await request(s.app)
      .post('/login/poll')
      .type('form')
      .send({ device: hidden(login.text, 'device') });
    expect(late.body.status).toBe('failed');
    expect(s.tado.state.devicePolls).toBe(0);
  });
});

describe('Tokens', () => {
  it("issues tokens that expire before tado's access token", async () => {
    const s = setup();
    const { res } = await tokens(s);
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe('Bearer');
    expect(res.body.expires_in).toBe(599 - 60);
    expect(res.body.access_token).not.toContain('tado-access');
    expect(res.body.refresh_token).not.toContain('tado-refresh');
  });

  it('refuses to exchange a code twice', async () => {
    const s = setup();
    const { client, verifier, poll } = await signIn(s);
    const code = new URL(poll.body.redirect as string).searchParams.get('code');
    const form = {
      grant_type: 'authorization_code',
      client_id: client,
      code,
      code_verifier: verifier,
      redirect_uri: CLAUDE,
    };
    expect((await request(s.app).post('/token').type('form').send(form)).status).toBe(200);
    expect((await request(s.app).post('/token').type('form').send(form)).status).toBe(400);
  });

  it('mirrors tado refresh token rotation, one tado refresh per refresh', async () => {
    const s = setup();
    const { client, res } = await tokens(s);
    const first = await refresh(s.app, client, res.body.refresh_token as string);
    expect(first.status).toBe(200);
    expect(s.tado.state.refreshes).toBe(1);
    const second = await refresh(s.app, client, first.body.refresh_token as string);
    expect(second.status).toBe(200);
    expect(s.tado.state.refreshes).toBe(2);
    // The new access token works on /mcp.
    const call = await callTool(s.app, second.body.access_token as string, 'list_homes');
    expect(call.status).toBe(200);
  });

  it('gives a repeated or racing refresh the same answer instead of spending the token twice', async () => {
    const s = setup();
    const { client, res } = await tokens(s);
    s.tado.state.refreshDelayMs = 20;
    const token = res.body.refresh_token as string;
    const [a, b] = await Promise.all([
      refresh(s.app, client, token),
      refresh(s.app, client, token),
    ]);
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(s.tado.state.refreshes).toBe(1);

    // Later on, a replay reaches tado, which has revoked it.
    s.clock.now += 6 * 60 * 1000;
    const replay = await refresh(s.app, client, token);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
  });

  it('says try again when tado is down, without ending the sign-in', async () => {
    const s = setup();
    const { client, res } = await tokens(s);
    s.tado.state.loginDown = true;
    const down = await refresh(s.app, client, res.body.refresh_token as string);
    expect(down.status).toBe(500);
    s.tado.state.loginDown = false;
    expect((await refresh(s.app, client, res.body.refresh_token as string)).status).toBe(200);
  });

  it('ends the sign-in at refresh once the account leaves ALLOWED_USERS', async () => {
    const s = setup();
    const { client, res } = await tokens(s);
    const strict = createApp(
      loadConfig({
        PUBLIC_URL: BASE,
        OAUTH_TOKEN_KEY: KEY,
        SIGNIN_PASSPHRASE: PASSPHRASE,
        ALLOWED_USERS: 'someone@example.com',
      }),
      { logger: createLogger({ level: 'silent' }), fetch: s.tado.fetch, now: () => s.clock.now },
    );
    const denied = await refresh(strict, client, res.body.refresh_token as string);
    expect(denied.status).toBe(400);
    const call = await callTool(strict, res.body.access_token as string, 'list_homes');
    expect(call.status).toBe(403);
  });

  it('expires access tokens with tado', async () => {
    const s = setup();
    const { res } = await tokens(s);
    s.clock.now += 600_000;
    const call = await callTool(s.app, res.body.access_token as string, 'list_homes');
    expect(call.status).toBe(401);
    expect(call.headers['www-authenticate']).toContain('invalid_token');
  });
});

describe('Tools over HTTP', () => {
  it('lists homes and reports the quota seen at sign-in', async () => {
    const s = setup();
    const { res } = await tokens(s);
    const token = res.body.access_token as string;
    const homes = await callTool(s.app, token, 'list_homes');
    expect(homes.body.result.structuredContent).toEqual({
      homes: [{ homeId: HOME_ID, name: `Home ${HOME_ID}`, timeZone: 'Europe/London' }],
    });
    const usage = await callTool(s.app, token, 'get_api_usage');
    expect(usage.body.result.structuredContent).toMatchObject({
      known: true,
      dailyLimit: 20_000,
      remaining: 18_998,
      plan: 'tado subscription (Auto-Assist)',
      blocked: false,
    });
  });

  it('never logs the email, tokens, codes or passphrase', async () => {
    const s = setup();
    const { client, code, res } = await tokens(s);
    await callTool(s.app, res.body.access_token as string, 'list_homes');
    await refresh(s.app, client, res.body.refresh_token as string);
    const log = s.lines.join('\n');
    for (const secret of [
      EMAIL,
      PASSPHRASE,
      'tado-access-',
      'tado-refresh-',
      'device-code-',
      'Example Street',
      code ?? 'no-code',
      res.body.access_token as string,
      res.body.refresh_token as string,
    ]) {
      expect(log, secret).not.toContain(secret);
    }
    const audits = s.lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === 'audit');
    expect(audits.map((line) => line.event ?? line.tool)).toEqual([
      'login_started',
      'login',
      'list_homes',
      'refresh',
    ]);
  });
});
