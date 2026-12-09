import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

/** A tado X home the signed-in account can see, as recorded at sign-in. */
export interface Home {
  id: number;
  name: string;
  /** IANA time zone, e.g. Europe/London. */
  timeZone: string;
}

const REDACTED = '[REDACTED]';

/**
 * Who is calling, for one HTTP request: the tado account's email, its tado access token and its
 * homes, all opened from our sealed access token. Never persisted; every way of turning it into
 * text is redacted so an accidental log line can't leak the email or token.
 */
export class TadoSession {
  readonly #email: string;
  readonly #accessToken: string;
  readonly #homes: readonly Home[];

  constructor(email: string, accessToken: string, homes: readonly Home[]) {
    if (email.length === 0) throw new Error('Email is required');
    if (accessToken.length === 0) throw new Error('Access token is required');
    this.#email = email.trim().toLowerCase();
    this.#accessToken = accessToken;
    this.#homes = homes.map((home) => ({ ...home }));
    Object.freeze(this);
  }

  /** The tado account email, lower-cased. Personal data: don't log it. */
  get email(): string {
    return this.#email;
  }

  /** The tado access token. Hand it only to tado. */
  get accessToken(): string {
    return this.#accessToken;
  }

  get homes(): readonly Home[] {
    return this.#homes;
  }

  /** Opaque, stable key for per-account limits and quota tracking. */
  get accountKey(): string {
    return accountKey(this.#email);
  }

  toJSON(): Record<string, string> {
    return { email: REDACTED, accessToken: REDACTED };
  }

  toString(): string {
    return `TadoSession(${REDACTED})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export function accountKey(email: string): string {
  return createHash('sha256')
    .update(`tado-mcp/account/${email.trim().toLowerCase()}`)
    .digest('base64url')
    .slice(0, 22);
}
