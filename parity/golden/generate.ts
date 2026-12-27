/**
 * Writes the golden files from the TypeScript source.
 *
 *   npx tsx parity/golden/generate.ts            server.json: run after changing a tool
 *   npx tsx parity/golden/generate.ts --tokens   tokens.json too: see the warning in README.md
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { fingerprint, type TokenKind, TokenSealer } from '../../src/oauth/sealer.js';
import { goldenPath, type GoldenTokens } from '../support/golden.js';
import { TEST_KEY } from '../support/testKey.js';
import { describeServer } from './describe.js';

async function write(file: string, data: object): Promise<void> {
  const target = goldenPath(file);
  const options = await resolveConfig(target);
  writeFileSync(target, await format(JSON.stringify(data), { ...options, filepath: target }));
}

function tokens(): GoldenTokens {
  const key = Buffer.from(TEST_KEY, 'base64');
  const sealer = new TokenSealer(key);
  // Whole seconds. Issued 2026-12-01, and good until 2100 so these files don't go stale.
  const iat = 1_796_083_200;
  const exp = 4_102_444_800;
  const past = iat + 600;

  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const verifier = 'parity-kit-code-verifier-0123456789-abcdefghijk';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const client = { r: [redirect, 'http://localhost:3118/callback'], n: 'Claude', iat };
  const clientId = sealer.seal('client', client);
  const cid = fingerprint(clientId);
  const account = {
    sub: 'user@example.com',
    h: [
      { i: 1234, n: 'Home', tz: 'Europe/London' },
      { i: 5678, n: 'Chalet d’été ❄️', tz: 'Europe/Zurich' },
    ],
  };
  const bareRequest = { cid, r: redirect, cc: challenge, exp };
  const request = { ...bareRequest, st: 'xyz', n: 'Claude' };
  const bareAccess = { cid, exp, at: 'example-tado-access', ...account };
  const access = { ...bareAccess, n: 'Claude' };
  const bareRefresh = { cid, exp, rt: 'example-tado-refresh', ...account };
  const refresh = { ...bareRefresh, n: 'Claude' };

  const valid: GoldenTokens['valid'] = [
    { name: 'client', kind: 'client', token: clientId, payload: client },
  ];
  const add = (name: string, kind: TokenKind, payload: Record<string, unknown>) => {
    const token = sealer.seal(kind, payload);
    valid.push({ name, kind, token, payload });
    return token;
  };
  add('client without a name', 'client', { r: [redirect], iat });
  add('request', 'request', request);
  add('request without state or client name', 'request', bareRequest);
  add('device', 'device', {
    ...request,
    dc: 'example-device-code',
    uc: 'ABC123',
    url: 'https://login.tado.com/oauth2/device?user_code=ABC123&client_id=example',
    iv: 5,
  });
  add('code', 'code', {
    cid,
    r: redirect,
    cc: challenge,
    jti: 'AAAAAAAAAAAAAAAAAAAAAA',
    exp,
    at: 'example-tado-access',
    atx: exp,
    rt: 'example-tado-refresh',
    ...account,
  });
  const accessToken = add('access', 'access', access);
  add('access without a client name', 'access', bareAccess);
  add('access that opens but has expired', 'access', { ...access, exp: past });
  const refreshToken = add('refresh', 'refresh', refresh);
  add('refresh without a client name', 'refresh', bareRefresh);
  add('refresh that opens but has expired', 'refresh', { ...refresh, exp: past });

  const altered = (index: number) => {
    const raw = Buffer.from(accessToken, 'base64url');
    raw[index] = (raw[index] ?? 0) ^ 1;
    return raw.toString('base64url');
  };
  const length = Buffer.from(accessToken, 'base64url').length;
  const otherKey = createHash('sha256').update('another key').digest();
  const invalid: GoldenTokens['invalid'] = [
    { name: 'a refresh token used as an access token', kind: 'access', token: refreshToken },
    { name: 'an access token used as a refresh token', kind: 'refresh', token: accessToken },
    { name: 'a client id used as an access token', kind: 'access', token: clientId },
    { name: 'another version byte', kind: 'access', token: altered(0) },
    { name: 'an altered IV', kind: 'access', token: altered(1) },
    { name: 'an altered tag', kind: 'access', token: altered(13) },
    { name: 'altered ciphertext', kind: 'access', token: altered(length - 1) },
    {
      name: 'sealed with another key',
      kind: 'access',
      token: new TokenSealer(otherKey).seal('access', access),
    },
    { name: 'cut short', kind: 'access', token: accessToken.slice(0, 38) },
    { name: 'with base64 padding', kind: 'access', token: `${accessToken}==` },
    { name: 'empty', kind: 'access', token: '' },
    { name: 'not base64url', kind: 'access', token: 'not a token!' },
  ];

  return {
    note: 'Sealed by the TypeScript TokenSealer with a public test key. Nothing here is real.',
    key: TEST_KEY,
    valid,
    invalid,
    fingerprints: [clientId, 'example', 'é'].map((value) => ({
      value,
      fingerprint: fingerprint(value),
    })),
    pkce: [
      { verifier, challenge },
      // The example in RFC 7636, appendix B.
      {
        verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
        challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      },
    ],
  };
}

await write('server.json', await describeServer());
if (process.argv.includes('--tokens')) await write('tokens.json', tokens());
