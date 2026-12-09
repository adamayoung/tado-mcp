/**
 * The ALLOWED_USERS check: entries are lower-cased tado account emails. An empty list allows any
 * account (each still has to approve the sign-in in tado and pass the sign-in passphrase).
 */
export function allowList(entries: readonly string[]): (email: string) => boolean {
  const allowed = new Set(entries);
  return (email) => allowed.size === 0 || allowed.has(email.trim().toLowerCase());
}
