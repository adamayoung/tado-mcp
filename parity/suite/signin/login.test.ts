import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint } from '../../../src/oauth/sealer.js';
import { fake } from '../../support/fake.js';
import { goldenTokens } from '../../support/golden.js';
import { expectNoSecrets, sealer, seconds } from '../../support/mcp.js';
import { CLAUDE, codeIn, hidden, OAuthClient } from '../../support/oauth.js';
import { Server } from '../../support/server.js';
import { BASE, PASSPHRASE } from '../../support/testKey.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: Server;
beforeAll(async () => {
  server = await Server.start();
});
afterAll(() => server.remove());
beforeEach(async () => {
  await fake.reset();
});

/** A device sign-in sealed here, with whatever this test needs different. */
function sealedDevice(changes: Record<string, unknown> = {}): string {
  const golden = goldenTokens().valid.find(({ name }) => name === 'device');
  const dc = `device-code-${randomUUID()}`;
  return sealer.seal('device', { ...golden?.payload, exp: seconds() + 300, dc, ...changes });
}

describe('The passphrase', () => {
  it('is checked before tado is asked, and rate limited per address', async () => {
    const { deviceStarts } = await fake.read();
    const client = new OAuthClient(server);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { login } = await client.start('wrong passphrase!!');
      expect(login.status).toBe(401);
      expect(login.text).toContain('name="passphrase"');
    }
    // Even the right one now.
    const blocked = await client.start();
    expect(blocked.login.status).toBe(429);
    const wait = Number(blocked.login.headers['retry-after']);
    expect(wait).toBeGreaterThan(890);
    expect(wait).toBeLessThanOrEqual(900);
    expect((await fake.read()).deviceStarts).toBe(deviceStarts);

    expect(await server.audits(client.address, 4)).toMatchObject([
      { audit: 'auth', event: 'login_failed', step: 'passphrase', ip: client.address },
      { event: 'login_failed' },
      { event: 'login_failed' },
      { event: 'login_rate_limited' },
    ]);
    // Someone else can still sign in.
    expect((await new OAuthClient(server).start()).login.status).toBe(200);
  });

  it('needs a sign-in request this server sealed, still in date', async () => {
    const client = new OAuthClient(server);
    const { payload } = goldenTokens().valid.find(({ name }) => name === 'request') ?? {};
    const old = sealer.seal('request', { ...payload, exp: seconds() - 1 });
    for (const request of ['forged', old, sealedDevice()]) {
      const res = await client.form('/login', { request, passphrase: PASSPHRASE });
      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toMatch(/^text\/html/);
    }
    expect((await client.form('/login', {})).status).toBe(400);
  });
});

describe('Approving in tado', () => {
  it('shows the code and a link that names the client, and seals the rest', async () => {
    const { login, clientId, challenge } = await new OAuthClient(server).start();
    expect(login.status).toBe(200);
    expect(login.text).toContain('ABC123');
    const link =
      'https://login.tado.com/oauth2/device?user_code=ABC123' +
      '&client_id=1bb50063-6b0c-4d11-bd99-387f4a91cc46';
    expect(login.text).toContain(link.replace('&', '&amp;'));
    expect(login.text).not.toContain('device-code-');
    const policy = login.headers['content-security-policy'] ?? '';
    const nonce = /script-src 'nonce-([^']+)'; connect-src 'self'; /.exec(policy)?.[1] ?? 'none';
    expect(login.text).toContain(`<script nonce="${nonce}">`);

    const device = sealer.open('device', hidden(login.text, 'device')) as Record<string, unknown>;
    expect(device).toEqual({
      cid: fingerprint(clientId),
      r: CLAUDE,
      cc: challenge,
      st: 'xyz',
      n: 'Claude',
      exp: expect.any(Number) as number,
      dc: expect.stringMatching(/^device-code-\d+$/) as string,
      uc: 'ABC123',
      url: link,
      iv: 1,
    });
    // As long as tado's own code lasts.
    expect(Math.abs((device.exp as number) - seconds() - 300)).toBeLessThanOrEqual(3);
  });

  it('gives each page its own nonce', async () => {
    const client = new OAuthClient(server);
    const [a, b] = [await client.start(), await client.start()];
    expect(a.login.headers['content-security-policy']).not.toBe(
      b.login.headers['content-security-policy'],
    );
  });

  it('keeps waiting, a little slower, when a check fails', async () => {
    const client = new OAuthClient(server);
    await fake.set({ loginDown: true });
    const device = hidden((await client.start()).login.text, 'device');
    expect((await client.poll(device)).body).toEqual({ status: 'pending', interval: 2 });
  });

  it("waits at tado's pace, then redirects with code, state and iss", async () => {
    await fake.reset({ interval: 2 });
    const client = new OAuthClient(server);
    const { login } = await client.start();
    const device = hidden(login.text, 'device');
    const first = await client.poll(device);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toEqual({ status: 'pending', interval: 2 });

    // Too soon: tado isn't asked again.
    await fake.set({ device: 'approved' });
    expect((await client.poll(device)).body.status).toBe('pending');
    expect((await fake.read()).devicePolls).toBe(1);

    await sleep(2_050);
    const done = await client.poll(device);
    expect(done.body.status).toBe('done');
    const location = new URL(done.body.redirect as string);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect([...location.searchParams.keys()].sort()).toEqual(['code', 'iss', 'state']);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });

  it('slows down when tado says so', async () => {
    const client = new OAuthClient(server);
    await fake.set({ device: 'slow_down' });
    const device = hidden((await client.start()).login.text, 'device');
    expect((await client.poll(device)).body).toEqual({ status: 'pending', interval: 6 });
  });

  it('works without the script, through the button', async () => {
    const client = new OAuthClient(server);
    const device = hidden((await client.start()).login.text, 'device');
    const early = await client.form('/login/complete', { device });
    expect(early.status).toBe(200);
    expect(hidden(early.text, 'device')).toBe(device);
    expect(early.text).toContain('role="alert"');
    await fake.set({ device: 'approved' });
    await sleep(1_050);
    const done = await client.form('/login/complete', { device });
    expect(done.status).toBe(303);
    expect(done.headers.location).toMatch(`${CLAUDE}?code=`);
    expect(done.headers['cache-control']).toBe('no-store');
    expect(done.headers['referrer-policy']).toBe('no-referrer');
  });

  it('gives a lost answer again, for one exchange only', async () => {
    const client = new OAuthClient(server);
    const { clientId, verifier, device, poll } = await client.signIn();
    const again = await client.poll(device);
    const button = await client.form('/login/complete', { device });
    expect(again.body.status).toBe('done');
    expect(button.status).toBe(303);
    expect((await fake.read()).devicePolls).toBe(1);

    const codes = [
      again.body.redirect as string,
      poll.body.redirect as string,
      button.headers.location ?? '',
    ].map(codeIn);
    expect(new Set(codes).size).toBe(3);
    const statuses = [];
    for (const code of codes) {
      statuses.push((await client.exchange(clientId, code, verifier)).status);
    }
    expect(statuses).toEqual([200, 400, 400]);
  });

  it('gives 20 racing checks one tado sign-in', async () => {
    const client = new OAuthClient(server);
    const device = hidden((await client.start()).login.text, 'device');
    await fake.set({ device: 'approved', meDelayMs: 200 });
    const polls = await Promise.all(Array.from({ length: 20 }, () => client.poll(device)));
    for (const poll of polls) expect(poll.body.status).toBe('done');
    const ids = polls.map(({ body }) => {
      const code = sealer.open('code', codeIn(body.redirect as string));
      return (code as { jti: string }).jti;
    });
    expect(new Set(ids).size).toBe(1);
    const { devicePolls, requests } = await fake.read();
    expect(devicePolls).toBe(1);
    expect(requests).toEqual(['my /api/v2/me', 'my /api/v2/homes/1234']);
  });

  it('keeps going after a restart, since the page carries the sign-in', async () => {
    const before = await Server.start();
    const after = await Server.start();
    try {
      const { login } = await new OAuthClient(before).start();
      await fake.set({ device: 'approved' });
      const poll = await new OAuthClient(after).poll(hidden(login.text, 'device'));
      expect(poll.body.status).toBe('done');
    } finally {
      await Promise.all([before.remove(), after.remove()]);
    }
  });
});

describe('Sign-ins that fail', () => {
  it('say the same whether tado declined or the account is not allowed', async () => {
    const strict = await Server.start({ ALLOWED_USERS: 'someone@example.com' });
    try {
      const refused = new OAuthClient(strict);
      const { poll } = await refused.signIn();
      expect(poll.status).toBe(403);
      expect(poll.body).toMatchObject({ status: 'failed', message: expect.any(String) as string });

      const declined = new OAuthClient(strict);
      const { login } = await declined.start();
      await fake.set({ device: 'denied' });
      const denied = await declined.poll(hidden(login.text, 'device'));
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual(poll.body);

      expect((await strict.audits(refused.address, 2))[1]?.event).toBe('login_not_allowed');
      expect((await strict.audits(declined.address, 2))[1]).toMatchObject({
        event: 'login_failed',
        step: 'declined',
      });

      await fake.reset({ email: 'Someone@Example.com' });
      expect((await new OAuthClient(strict).signIn()).poll.body.status).toBe('done');
    } finally {
      await strict.remove();
    }
  });

  it('refuse an account with no tado X home', async () => {
    await fake.reset({ homes: { 1234: 'PRE_LINE_X' } });
    const { poll } = await new OAuthClient(server).signIn();
    expect(poll.status).toBe(400);
    expect(poll.body.message).toContain('tado X');
  });

  it('refuse forged and expired sign-ins without asking tado', async () => {
    const client = new OAuthClient(server);
    const forged = await client.poll('abc');
    expect(forged.status).toBe(400);
    expect(forged.body.status).toBe('failed');
    const late = await client.poll(sealedDevice({ exp: seconds() - 1 }));
    expect(late.body.status).toBe('failed');
    expect((await fake.read()).devicePolls).toBe(0);
  });

  it("don't let one account's used-up quota block another's", async () => {
    await fake.set({ quotaUsedUp: true });
    expect((await new OAuthClient(server).signIn()).poll.status).toBe(502);
    await fake.set({ quotaUsedUp: false });
    expect((await new OAuthClient(server).signIn()).poll.body.status).toBe('done');
  });
});

describe('The code', () => {
  it('carries exactly what the token endpoint needs', async () => {
    const email = `${randomUUID()}@Example.com`;
    await fake.reset({ email, homes: { 1234: 'LINE_X', 5678: 'PRE_LINE_X' } });
    const client = new OAuthClient(server);
    const { clientId, challenge, poll } = await client.signIn();
    const code = codeIn(poll.body.redirect as string);
    const payload = sealer.open('code', code) as Record<string, number>;
    expect(payload).toEqual({
      cid: fingerprint(clientId),
      r: CLAUDE,
      cc: challenge,
      jti: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) as string,
      exp: expect.any(Number) as number,
      sub: email.toLowerCase(),
      at: expect.stringMatching(/^tado-access-\d+$/) as string,
      atx: expect.any(Number) as number,
      rt: expect.stringMatching(/^tado-refresh-\d+$/) as string,
      h: [{ i: 1234, n: 'Home 1234', tz: 'Europe/London' }],
    });
    expect(Math.abs((payload.exp ?? 0) - seconds() - 60)).toBeLessThanOrEqual(2);
    expect(Math.abs((payload.atx ?? 0) - seconds() - 599)).toBeLessThanOrEqual(2);
    await expectNoSecrets(server, [email, email.toLowerCase(), code, PASSPHRASE, 'tado-access-']);
  });
});
