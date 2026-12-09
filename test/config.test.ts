import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PASSPHRASE = 'correct horse battery staple';
const BASE = {
  PUBLIC_URL: 'https://mcp.example.com',
  OAUTH_TOKEN_KEY: KEY,
  SIGNIN_PASSPHRASE: PASSPHRASE,
};

describe('loadConfig', () => {
  it('uses container-friendly defaults', () => {
    const config = loadConfig(BASE);
    expect(config).toMatchObject({
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      allowedHosts: [],
      allowedUsers: [],
      authFailureLimit: 10,
      authFailureWindowMs: 900_000,
      callLimits: { perMinute: 60, perHour: 600 },
      trustProxy: 'loopback',
      tadoClientId: '1bb50063-6b0c-4d11-bd99-387f4a91cc46',
    });
    expect(config.oauth.publicUrl.href).toBe('https://mcp.example.com/');
    expect(config.oauth.tokenKey).toEqual(Buffer.alloc(32, 7));
    expect(config.oauth.signInPassphrase).toBe(PASSPHRASE);
    expect(config.oauth.accessTokenTtlSeconds).toBe(3600);
    expect(config.oauth.refreshTokenTtlSeconds).toBe(30 * 86_400);
    expect(config.oauth.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
  });

  it('requires the public URL, token key and passphrase', () => {
    expect(() => loadConfig({})).toThrow(/PUBLIC_URL/);
    expect(() => loadConfig({ ...BASE, OAUTH_TOKEN_KEY: '' })).toThrow(/OAUTH_TOKEN_KEY/);
    expect(() => loadConfig({ ...BASE, SIGNIN_PASSPHRASE: '' })).toThrow(/SIGNIN_PASSPHRASE/);
  });

  it('parses lists and treats empty values as unset', () => {
    const config = loadConfig({
      ...BASE,
      PORT: '',
      ALLOWED_HOSTS: 'mcp.example.com, localhost',
      ALLOWED_USERS: 'Me@Example.com, other@example.com',
      AUTH_FAILURE_WINDOW_SECONDS: '60',
    });
    expect(config.port).toBe(3000);
    expect(config.allowedHosts).toEqual(['mcp.example.com', 'localhost']);
    expect(config.allowedUsers).toEqual(['me@example.com', 'other@example.com']);
    expect(config.authFailureWindowMs).toBe(60_000);
  });

  it('refuses ALLOWED_USERS entries that are not emails', () => {
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: 'me' })).toThrow(/emails/);
    expect(() => loadConfig({ ...BASE, ALLOWED_USERS: 'tado:me@example.com' })).toThrow(/emails/);
  });

  it('reads tool call limits and rejects zero', () => {
    const config = loadConfig({ ...BASE, READ_CALLS_PER_MINUTE: '5', READ_CALLS_PER_HOUR: '50' });
    expect(config.callLimits).toEqual({ perMinute: 5, perHour: 50 });
    expect(() => loadConfig({ ...BASE, READ_CALLS_PER_HOUR: '0' })).toThrow(/READ_CALLS_PER_HOUR/);
  });

  it('parses TRUST_PROXY as loopback or a hop count', () => {
    expect(loadConfig({ ...BASE, TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
    expect(loadConfig({ ...BASE, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(() => loadConfig({ ...BASE, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('rejects invalid values', () => {
    expect(() => loadConfig({ ...BASE, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...BASE, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });

  it('rejects a bad PUBLIC_URL', () => {
    expect(() => loadConfig({ ...BASE, PUBLIC_URL: 'http://mcp.example.com' })).toThrow(/https/);
    expect(() => loadConfig({ ...BASE, PUBLIC_URL: 'https://mcp.example.com/mcp' })).toThrow(
      /origin/,
    );
    expect(loadConfig({ ...BASE, PUBLIC_URL: 'http://localhost:3000' }).oauth).toBeDefined();
  });

  it('rejects a key that is not 32 base64 bytes, without echoing it', () => {
    const short = Buffer.alloc(16, 1).toString('base64');
    try {
      loadConfig({ ...BASE, OAUTH_TOKEN_KEY: short });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/OAUTH_TOKEN_KEY/);
      expect(String(error)).not.toContain(short);
    }
  });

  it('rejects a short passphrase or an unresolved Key Vault reference, without echoing them', () => {
    try {
      loadConfig({ ...BASE, SIGNIN_PASSPHRASE: 'short-one' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/at least 12/);
      expect(String(error)).not.toContain('short-one');
    }
    expect(() =>
      loadConfig({ ...BASE, SIGNIN_PASSPHRASE: '@Microsoft.KeyVault(SecretUri=https://x/)' }),
    ).toThrow(/Key Vault/);
  });

  it('rejects non-https extra redirect URIs', () => {
    expect(() => loadConfig({ ...BASE, OAUTH_REDIRECT_URIS: 'http://app.example.com/cb' })).toThrow(
      /OAUTH_REDIRECT_URIS/,
    );
  });
});
