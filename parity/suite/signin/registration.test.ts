import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE, OAuthClient, pkce } from '../../support/oauth.js';
import { sealer, seconds } from '../../support/mcp.js';
import { Server } from '../../support/server.js';
import { BASE, EXTRA_REDIRECT, RESOURCE } from '../../support/testKey.js';

let server: Server;
beforeAll(async () => {
  server = await Server.start();
});
afterAll(() => server.remove());

describe('Metadata', () => {
  it('describes the authorization server (RFC 8414, RFC 9207)', async () => {
    const res = await new OAuthClient(server).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    // Web-based clients read these from another origin.
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      issuer: `${BASE}/`,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it.each(['', '/mcp'])('describes the resource at oauth-protected-resource%s', async (path) => {
    const res = await new OAuthClient(server).get(`/.well-known/oauth-protected-resource${path}`);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.body).toEqual({
      resource: RESOURCE,
      authorization_servers: [`${BASE}/`],
      resource_name: 'tado smart heating',
    });
  });
});

describe('Registration', () => {
  it('answers with a public client whose id is its own sealed details', async () => {
    const redirects = [CLAUDE, 'http://localhost:3118/callback'];
    const before = seconds();
    const res = await new OAuthClient(server).register({ redirect_uris: redirects });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const { client_id: id, client_id_issued_at: iat, ...rest } = res.body;
    expect(rest).toEqual({
      client_name: 'Claude',
      redirect_uris: redirects,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(iat).toBeGreaterThanOrEqual(before);
    expect(sealer.open('client', id as string)).toEqual({ r: redirects, n: 'Claude', iat });
  });

  it.each([
    CLAUDE,
    EXTRA_REDIRECT,
    'http://localhost/callback',
    'http://localhost:3118/callback?from=app',
    'http://127.0.0.1:51234/',
    'http://[::1]:8080/cb',
  ])('accepts %s', async (uri) => {
    expect((await new OAuthClient(server).register({ redirect_uris: [uri] })).status).toBe(201);
  });

  it.each([
    'https://evil.example.com/callback',
    `${CLAUDE}/`,
    `${CLAUDE}?next=x`,
    'https://claude.ai.evil.example/api/mcp/auth_callback',
    'http://claude.ai/api/mcp/auth_callback',
    'http://localhost.evil.example/cb',
    'http://localhost@evil.example/cb',
    'http://user:pw@localhost/cb',
    'http://localhost/cb#fragment',
    'http://127.0.0.2/cb',
    'http://0.0.0.0/cb',
    'http://evil.example\\@localhost/cb',
    'https://localhost/cb',
    'myapp://callback',
    'javascript:alert(1)',
    `http://localhost/${'x'.repeat(600)}`,
    'not a url',
    '',
  ])('refuses %j', async (uri) => {
    const res = await new OAuthClient(server).register({ redirect_uris: [uri] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it.each([
    'http://LOCALHOST/cb',
    'http://127.1/cb',
    'http://0x7f.0.0.1/cb',
    'http://127.0.0.1:80\\@evil.example/',
    'http://localhost\\.evil.example/',
    ' http://localhost/cb',
    'http://local\thost/cb',
  ])('only accepts the odd spelling %j if a browser would stay on this computer', async (uri) => {
    // A server may be stricter than a browser here, but never looser.
    const res = await new OAuthClient(server).register({ redirect_uris: [uri] });
    if (res.status === 201) {
      expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(uri).hostname);
    } else {
      expect(res.status).toBe(400);
    }
  });

  it('takes 1 to 5 redirect URIs, all of them allowed', async () => {
    const client = new OAuthClient(server);
    const loopback = (count: number) =>
      Array.from({ length: count }, (_, index) => `http://localhost:${3000 + index}/cb`);
    for (const [uris, status] of [
      [[], 400],
      [loopback(5), 201],
      [loopback(6), 400],
      [[CLAUDE, 'https://evil.example/cb'], 400],
    ] as const) {
      expect((await client.register({ redirect_uris: uris })).status).toBe(status);
    }
  });

  it('is limited to 30 per address in 15 minutes', async () => {
    const client = new OAuthClient(server);
    for (let count = 0; count < 30; count += 1) {
      expect((await client.register()).status).toBe(201);
    }
    expect((await client.register()).status).toBe(429);
    expect((await new OAuthClient(server).register()).status).toBe(201);
  });
});

describe('/authorize', () => {
  it('shows the passphrase page, sealed around the request', async () => {
    const client = new OAuthClient(server);
    const clientId = await client.clientId();
    const { challenge } = pkce();
    const page = await client.authorize(clientId, challenge);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.headers).toMatchObject({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai; " +
        "frame-ancestors 'none'; base-uri 'none'",
    });
    expect(page.text).toContain('name="passphrase"');
    expect(page.text).toContain('action="/login"');
    expect(page.text).toContain('claude.ai');
  });

  it('escapes the name an app registers with', async () => {
    const client = new OAuthClient(server);
    const name = `<img src=x onerror="alert('1')">&`;
    const res = await client.register({ client_name: name });
    const page = await client.authorize(res.body.client_id as string, pkce().challenge);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('<img');
    expect(page.text).toContain('&lt;img');
  });

  it.each([
    ['an unknown client', { client_id: 'nope' }, 'invalid_client'],
    ['an unregistered redirect', { redirect_uri: EXTRA_REDIRECT }, 'invalid_request'],
    ['a longer redirect', { redirect_uri: `${CLAUDE}/x` }, 'invalid_request'],
  ])('never redirects for %s', async (_, overrides, error) => {
    const client = new OAuthClient(server);
    const res = await client.authorize(await client.clientId(), pkce().challenge, overrides);
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(res.body.error).toBe(error);
  });

  it.each([
    ['another response type', { response_type: 'token' }, 'invalid_request'],
    ['a plain challenge', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['a missing challenge', { code_challenge: '' }, 'invalid_request'],
    ['a challenge too short for S256', { code_challenge: 'short' }, 'invalid_request'],
    ['another resource', { resource: 'https://other.example/mcp' }, 'invalid_target'],
    ['another path here', { resource: `${BASE}/other` }, 'invalid_target'],
  ])('sends the app an error, with iss, for %s', async (_, overrides, error) => {
    const client = new OAuthClient(server);
    const res = await client.authorize(await client.clientId(), pkce().challenge, overrides);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect(location.searchParams.get('error')).toBe(error);
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(location.searchParams.has('code')).toBe(false);
  });

  it.each([RESOURCE, `${RESOURCE}/`, BASE, `${BASE}/`])('accepts resource %s', async (resource) => {
    const client = new OAuthClient(server);
    const res = await client.authorize(await client.clientId(), pkce().challenge, { resource });
    expect(res.status).toBe(200);
  });

  it("forgets a client whose redirect URI isn't allowed any more", async () => {
    const id = sealer.seal('client', { r: ['https://old.example.com/cb'], iat: seconds() });
    const res = await new OAuthClient(server).authorize(id, pkce().challenge, {
      redirect_uri: 'https://old.example.com/cb',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client');
  });
});
