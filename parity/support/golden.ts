import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { TokenKind } from '../../src/oauth/sealer.js';

export interface GoldenTool {
  name: string;
  [field: string]: unknown;
}

/** How the server introduces itself, and its tools. Written by golden/generate.ts. */
export interface GoldenServer {
  name: string;
  instructions: string;
  capabilities: Record<string, unknown>;
  tools: GoldenTool[];
}

export interface GoldenTokens {
  note: string;
  /** The OAUTH_TOKEN_KEY everything here was sealed with (base64). */
  key: string;
  /** Tokens that must open, and exactly what's inside. */
  valid: { name: string; kind: TokenKind; token: string; payload: Record<string, unknown> }[];
  /** Tokens that must not open as `kind`. */
  invalid: { name: string; kind: TokenKind; token: string }[];
  /** `cid` in a token is the fingerprint of the client id it was issued to. */
  fingerprints: { value: string; fingerprint: string }[];
  pkce: { verifier: string; challenge: string }[];
}

export const goldenPath = (file: string) => path.resolve(import.meta.dirname, '../golden', file);
const load = (file: string): unknown => JSON.parse(readFileSync(goldenPath(file), 'utf8'));

export const goldenServer = () => load('server.json') as GoldenServer;

/**
 * Capabilities with `listChanged` spelled out. MCP makes it optional and absent means false: the
 * TypeScript SDK sends the false, the Swift SDK leaves it out.
 */
export function explicitCapabilities(capabilities: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries((capabilities ?? {}) as Record<string, object>).map(([name, value]) => [
      name,
      name === 'tools' ? { listChanged: false, ...value } : value,
    ]),
  );
}

export const goldenTokens = () => load('tokens.json') as GoldenTokens;
