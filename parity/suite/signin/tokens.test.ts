import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint } from '../../../src/oauth/sealer.js';
import { fake } from '../../support/fake.js';
import { goldenTokens } from '../../support/golden.js';
import { callTool, expectNoSecrets, sealer, seconds } from '../../support/mcp.js';
import { CLAUDE, codeIn, OAuthClient } from '../../support/oauth.js';
import { Server } from '../../support/server.js';
import { PASSPHRASE } from '../../support/testKey.js';

const DAY = 86_400;

let server: Server;
beforeAll(async () => {
  server = await Server.start();
});
afterAll(() => server.remove());
beforeEach(async () => {
  await fake.reset();
});

const golden = (name: string) => {
  const found = goldenTokens().valid.find((token) => token.name === name);
  if (found === undefined) throw new Error(`no golden token called ${name}`);
  return found;
};

describe('Exchanging a code', () => {
  it("issues sealed tokens that end just before tado's", async () => {
    const { clientId, res, accessToken, refreshToken } = await new OAuthClient(server).tokens();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(Object.keys(res.body as object).sort()).toEqual([
      'access_token',
      'expires_in',
      'refresh_token',
      'token_type',
    ]);
    expect(res.body.token_type).toBe('Bearer');
    expect(res.body.expires_in).toBeGreaterThanOrEqual(536);
    expect(res.body.expires_in).toBeLessThanOrEqual(539);

    // Exactly these fields: a server switched to later has to be able to read them.
    const shared = {
      cid: fingerprint(clientId),
      n: 'Claude',
      sub: 'me@example.com',
      h: [{ i: 1234, n: 'Home 1234', tz: 'Europe/London' }],
    };
    const access = sealer.open('access', accessToken) as { exp: number };
    expect(access).toEqual({
      ...shared,
      exp: expect.any(Number) as number,
      at: expect.stringMatching(/^tado-access-\d+$/) as string,
    });
    const refresh = sealer.open('refresh', refreshToken) as { exp: number };
    expect(refresh).toEqual({
      ...shared,
      exp: expect.any(Number) as number,
      rt: expect.stringMatching(/^tado-refresh-\d+$/) as string,
    });
    expect(Math.abs(access.exp - seconds() - (res.body.expires_in as number))).toBeLessThan(3);
    expect(Math.abs(refresh.exp - seconds() - 30 * DAY)).toBeLessThan(3);
  });

  it('leaves the name out for a client that has none', async () => {
    const client = new OAuthClient(server);
    const { payload } = golden('code');
    const { token: clientId } = golden('client without a name');
    const code = { ...payload, cid: fingerprint(clientId), jti: randomUUID(), exp: seconds() + 60 };
    const verifier = goldenTokens().pkce[0]?.verifier ?? '';
    const res = await client.exchange(clientId, sealer.seal('code', code), verifier);
    expect(res.status).toBe(200);
    expect(sealer.open('access', res.body.access_token as string)).not.toHaveProperty('n');
  });

  it('works once, even for 10 racing exchanges', async () => {
    const client = new OAuthClient(server);
    const { clientId, verifier, poll } = await client.signIn();
    const code = codeIn(poll.body.redirect as string);
    const all = await Promise.all(
      Array.from({ length: 10 }, () => client.exchange(clientId, code, verifier)),
    );
    expect(all.filter(({ status }) => status === 200)).toHaveLength(1);
    for (const { status, body } of all) {
      if (status !== 200) expect([status, body.error]).toEqual([400, 'invalid_grant']);
    }
  });

  it('is refused unless every detail matches', async () => {
    const client = new OAuthClient(server);
    const { clientId, verifier, poll } = await client.signIn();
    const code = codeIn(poll.body.redirect as string);
    const other = await client.clientId();
    const attempts = [
      [await client.exchange(clientId, code, 'x'.repeat(43)), 'invalid_grant'],
      [await client.exchange(other, code, verifier), 'invalid_grant'],
      [await client.exchange(clientId, 'forged', verifier), 'invalid_grant'],
      [
        await client.exchange(clientId, code, verifier, { redirect_uri: 'http://localhost/cb' }),
        'invalid_grant',
      ],
      [
        await client.exchange(clientId, code, verifier, { resource: 'https://other.example/' }),
        'invalid_target',
      ],
      [await client.exchange('nope', code, verifier), 'invalid_client'],
      [await client.exchange(clientId, code, ''), undefined],
      [await client.form('/token', { grant_type: 'password' }), undefined],
      [
        await client.form('/token', { grant_type: 'password', client_id: clientId }),
        'unsupported_grant_type',
      ],
    ] as const;
    attempts.forEach(([res, error], index) => {
      expect(res.status, `attempt ${index}`).toBe(400);
      if (error !== undefined) expect(res.body.error, `attempt ${index}`).toBe(error);
    });
    // None of those used it up.
    expect((await client.exchange(clientId, code, verifier)).status).toBe(200);
  });

  it('is refused once the code has expired', async () => {
    const { payload } = golden('code');
    const code = sealer.seal('code', { ...payload, jti: randomUUID(), exp: seconds() - 1 });
    const verifier = goldenTokens().pkce[0]?.verifier ?? '';
    const res = await new OAuthClient(server).exchange(golden('client').token, code, verifier);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('accepts the client id in a Basic header', async () => {
    const client = new OAuthClient(server);
    const { clientId, verifier, poll } = await client.signIn();
    const res = await client.form(
      '/token',
      {
        grant_type: 'authorization_code',
        code: codeIn(poll.body.redirect as string),
        code_verifier: verifier,
        redirect_uri: CLAUDE,
      },
      { Authorization: `Basic ${Buffer.from(`${clientId}:`).toString('base64')}` },
    );
    expect(res.status).toBe(200);
  });
});

describe('Refreshing', () => {
  it("mirrors tado's rotation: one tado refresh for each of ours", async () => {
    const client = new OAuthClient(server);
    const { clientId, refreshToken } = await client.tokens();
    const first = await client.refresh(clientId, refreshToken);
    expect(first.status).toBe(200);
    expect(first.body.expires_in).toBeGreaterThanOrEqual(536);
    const second = await client.refresh(clientId, first.body.refresh_token as string);
    expect(second.status).toBe(200);
    expect((await fake.read()).refreshes).toBe(2);
    const homes = await callTool(server, second.body.access_token as string, 'list_homes');
    expect(homes.body.result.structuredContent.homes).toHaveLength(1);
  });

  it('gives 50 racing refreshes, and a later repeat, one answer', async () => {
    const client = new OAuthClient(server);
    const { clientId, refreshToken } = await client.tokens();
    await fake.set({ refreshDelayMs: 200 });
    const all = await Promise.all(
      Array.from({ length: 50 }, () => client.refresh(clientId, refreshToken)),
    );
    const repeat = await client.refresh(clientId, refreshToken);
    for (const res of [...all, repeat]) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual(all[0]?.body);
    }
    expect((await fake.read()).refreshes).toBe(1);
  });

  it('says try again when tado is down, without ending the sign-in', async () => {
    const client = new OAuthClient(server);
    const { clientId, refreshToken } = await client.tokens();
    await fake.set({ loginDown: true });
    const down = await client.refresh(clientId, refreshToken);
    expect(down.status).toBe(500);
    expect(down.body.error).toBe('server_error');
    await fake.set({ loginDown: false });
    expect((await client.refresh(clientId, refreshToken)).status).toBe(200);
  });

  it('ends the sign-in when tado has', async () => {
    const client = new OAuthClient(server);
    const token = sealer.seal('refresh', { ...golden('refresh').payload, rt: randomUUID() });
    const res = await client.refresh(golden('client').token, token);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('refuses an expired token, another client and forgeries without asking tado', async () => {
    const client = new OAuthClient(server);
    const clientId = golden('client').token;
    const attempts = [
      await client.refresh(clientId, golden('refresh that opens but has expired').token),
      await client.refresh(await client.clientId(), golden('refresh').token),
      await client.refresh(clientId, golden('access').token),
      await client.refresh(clientId, 'forged'),
    ];
    for (const { status, body } of attempts) {
      expect([status, body.error]).toEqual([400, 'invalid_grant']);
    }
    expect((await fake.read()).refreshes).toBe(0);
  });

  it('ends once the account leaves ALLOWED_USERS', async () => {
    const strict = await Server.start({ ALLOWED_USERS: 'someone@example.com' });
    try {
      const { clientId, refreshToken, accessToken } = await new OAuthClient(server).tokens();
      const denied = await new OAuthClient(strict).refresh(clientId, refreshToken);
      expect([denied.status, denied.body.error]).toEqual([400, 'invalid_grant']);
      expect((await fake.read()).refreshes).toBe(0);
      expect((await callTool(strict, accessToken, 'list_homes')).status).toBe(403);
    } finally {
      await strict.remove();
    }
  });
});

describe('Switching servers', () => {
  // With PARITY_PEER_IMAGE this is the cutover, and the rollback. Without, it's a restart.
  it('keeps a sign-in going, there and back', async () => {
    const peer = await Server.start({}, 'peer');
    try {
      let from = server;
      let { clientId, refreshToken, accessToken } = await new OAuthClient(from).tokens();
      for (const to of [peer, server, peer]) {
        // Straight away with the token the last server issued...
        expect((await callTool(to, accessToken, 'list_homes')).status).toBe(200);
        // ...and then with a refresh.
        const res = await new OAuthClient(to).refresh(clientId, refreshToken);
        expect(res.status).toBe(200);
        accessToken = res.body.access_token as string;
        refreshToken = res.body.refresh_token as string;
        from = to;
      }
      expect((await callTool(from, accessToken, 'list_homes')).status).toBe(200);
      expect((await fake.read()).refreshes).toBe(3);

      // And a client the first server registered can start a new sign-in on the other.
      clientId = await new OAuthClient(server).clientId();
      const page = await new OAuthClient(peer).authorize(clientId, 'c'.repeat(43));
      expect(page.status).toBe(200);
    } finally {
      await peer.remove();
    }
  });

  it('accepts a golden sign-in from the TypeScript server', async () => {
    await fake.set({ validRefreshTokens: ['example-tado-refresh'] });
    const client = new OAuthClient(server);
    const res = await client.refresh(golden('client').token, golden('refresh').token);
    expect(res.status).toBe(200);
    expect(sealer.open('access', res.body.access_token as string)).toMatchObject({
      sub: golden('refresh').payload.sub,
      h: golden('refresh').payload.h,
    });
  });
});

describe('The log', () => {
  it('has one audit line per step and no secrets', async () => {
    const email = `${randomUUID()}@example.com`;
    await fake.reset({ email });
    const client = new OAuthClient(server);
    const { clientId, code, accessToken, refreshToken, verifier, device } = await client.tokens();
    await callTool(server, accessToken, 'list_homes');
    const refreshed = await client.refresh(clientId, refreshToken);
    const lines = await server.audits(fingerprint(clientId), 4);
    expect(lines.map(({ event, tool }) => event ?? tool)).toEqual([
      'login_started',
      'login',
      'list_homes',
      'refresh',
    ]);
    await expectNoSecrets(server, [
      ...[email, PASSPHRASE, clientId, code, verifier, device, accessToken, refreshToken],
      ...[refreshed.body.access_token as string, refreshed.body.refresh_token as string],
      ...['tado-access-', 'tado-refresh-', 'device-code-', 'ABC123', 'Example Street'],
    ]);
  });
});
