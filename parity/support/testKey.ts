/**
 * Settings every server under test runs with. All of it is made up for this suite and public, so
 * none of it may ever be used on a real server.
 */

/** 32 bytes of ASCII: "parity-kit-public-test-key-32byt". */
export const TEST_KEY = Buffer.from('parity-kit-public-test-key-32byt', 'utf8').toString('base64');
export const PASSPHRASE = 'correct horse battery staple';
export const BASE = 'https://mcp.example.com';
export const RESOURCE = `${BASE}/mcp`;
export const EXTRA_REDIRECT = 'https://app.example.com/cb';
