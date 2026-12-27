/**
 * How much of the server under test is expected to exist. Each scope includes the ones before it:
 *
 * - `skeleton`: /healthz, the bearer check on /mcp, both MCP protocol generations, and whichever
 *   tools the server has (at least list_homes and get_api_usage).
 * - `signin`: OAuth metadata, registration, the sign-in pages, tokens and refreshes.
 * - `tools`: the full tool catalogue and tado behaviour behind it.
 */
export const SCOPES = ['skeleton', 'signin', 'tools'] as const;
export type Scope = (typeof SCOPES)[number];

export function inScope(scope: Scope, chosen = process.env.PARITY_SCOPE ?? 'tools'): boolean {
  const limit = SCOPES.findIndex((name) => name === chosen);
  if (limit < 0) throw new Error(`PARITY_SCOPE must be one of ${SCOPES.join(', ')}`);
  return SCOPES.indexOf(scope) <= limit;
}
