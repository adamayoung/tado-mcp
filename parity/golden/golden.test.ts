import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fingerprint, TokenSealer } from '../../src/oauth/sealer.js';
import { goldenServer, goldenTokens } from '../support/golden.js';
import { TEST_KEY } from '../support/testKey.js';
import { describeServer } from './describe.js';

describe('Golden files match the TypeScript source', () => {
  it('server.json (if this fails: npx tsx parity/golden/generate.ts)', async () => {
    expect(await describeServer()).toEqual(goldenServer());
  });

  const golden = goldenTokens();
  const sealer = new TokenSealer(Buffer.from(golden.key, 'base64'));

  it('tokens.json uses the public test key and covers every kind', () => {
    expect(golden.key).toBe(TEST_KEY);
    expect(new Set(golden.valid.map(({ kind }) => kind))).toEqual(
      new Set(['client', 'request', 'device', 'code', 'access', 'refresh']),
    );
  });

  it.each(golden.valid)('opens: $name', ({ kind, token, payload }) => {
    expect(sealer.open(kind, token)).toEqual(payload);
  });

  it.each(golden.invalid)('refuses: $name', ({ kind, token }) => {
    expect(sealer.open(kind, token)).toBeUndefined();
  });

  it('fingerprints and PKCE challenges', () => {
    for (const item of golden.fingerprints) expect(fingerprint(item.value)).toBe(item.fingerprint);
    for (const { verifier, challenge } of golden.pkce) {
      expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    }
  });
});
