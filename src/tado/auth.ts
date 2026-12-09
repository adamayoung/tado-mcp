import { z } from 'zod';
import type { Logger } from '../util/logger.js';
import { TadoError } from './errors.js';
import { TADO_LOGIN_URL } from './urls.js';

const TIMEOUT_MS = 15_000;

/** tado's answer to a device authorization request (RFC 8628). */
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  /** Where the user approves the sign-in, with the code and client id filled in. */
  verificationUrl: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export interface TadoTokens {
  accessToken: string;
  refreshToken: string;
  /** Lifetime of the access token, from tado's `expires_in`. */
  expiresInSeconds: number;
}

export type DevicePoll =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'ok'; tokens: TadoTokens };

const DeviceResponse = z.object({
  device_code: z.string().min(1).max(4096),
  user_code: z.string().min(1).max(64),
  verification_uri: z.url({ protocol: /^https$/ }),
  expires_in: z.number().int().positive().max(3600),
  interval: z.number().int().min(1).max(60).optional(),
});

const TokenResponse = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(4096),
  expires_in: z.number().int().positive(),
});

const OAuthErrorBody = z.object({ error: z.string() });

/** OAuth errors meaning the grant itself is dead (as opposed to tado being unwell). */
const AUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'invalid_request',
]);

/**
 * Talks to tado's OAuth server (login.tado.com): the device-code sign-in and token refresh.
 * tado refresh tokens rotate: every refresh revokes the token it was given.
 */
export class TadoAuthClient {
  readonly #fetch: typeof fetch;
  readonly #clientId: string;
  readonly #logger: Logger;

  constructor(options: { fetch: typeof fetch; clientId: string; logger: Logger }) {
    this.#fetch = options.fetch;
    this.#clientId = options.clientId;
    this.#logger = options.logger;
  }

  async startDeviceAuthorization(): Promise<DeviceAuthorization> {
    const res = await this.#post('device_authorize', { scope: 'offline_access' });
    if (!res.ok) {
      this.#logger.warn('tado device authorization refused', { status: res.status });
      throw new TadoError('upstream', 'tado did not start the sign-in');
    }
    const parsed = DeviceResponse.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) throw new TadoError('upstream', 'Unexpected answer from tado sign-in');
    const body = parsed.data;
    // Build the link ourselves: tado's verification_uri_complete has been seen without client_id,
    // which makes its page fail.
    const url = new URL(body.verification_uri);
    url.searchParams.set('user_code', body.user_code);
    url.searchParams.set('client_id', this.#clientId);
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUrl: url.href,
      expiresInSeconds: body.expires_in,
      intervalSeconds: body.interval ?? 5,
    };
  }

  /** Ask once whether the user has approved the device code yet. */
  async pollDeviceToken(deviceCode: string): Promise<DevicePoll> {
    const res = await this.#post('token', {
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (res.ok) return { status: 'ok', tokens: tokensFrom(body) };
    const error = OAuthErrorBody.safeParse(body);
    switch (error.success ? error.data.error : undefined) {
      case 'authorization_pending':
        return { status: 'pending' };
      case 'slow_down':
        return { status: 'slow_down' };
      case 'access_denied':
        return { status: 'denied' };
      case 'expired_token':
      case 'invalid_grant':
        return { status: 'expired' };
      default:
        this.#logger.warn('tado device token poll failed', { status: res.status });
        throw new TadoError('upstream', 'tado sign-in check failed');
    }
  }

  /** Exchange a refresh token for new tokens. The old refresh token is dead afterwards. */
  async refresh(refreshToken: string): Promise<TadoTokens> {
    const res = await this.#post('token', {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (res.ok) return tokensFrom(body);
    const error = OAuthErrorBody.safeParse(body);
    if (
      res.status >= 400 &&
      res.status < 500 &&
      error.success &&
      AUTH_ERRORS.has(error.data.error)
    ) {
      throw new TadoError('auth', 'tado no longer accepts this sign-in');
    }
    this.#logger.warn('tado token refresh failed', { status: res.status });
    throw new TadoError(
      res.status === 429 ? 'rate_limited' : 'upstream',
      'tado could not refresh the sign-in',
    );
  }

  async #post(path: string, fields: Record<string, string>): Promise<Response> {
    try {
      return await this.#fetch(new URL(path, TADO_LOGIN_URL), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ client_id: this.#clientId, ...fields }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.#logger.warn('tado sign-in server unreachable', { error });
      throw new TadoError('upstream', 'Could not reach tado');
    }
  }
}

function tokensFrom(body: unknown): TadoTokens {
  const parsed = TokenResponse.safeParse(body);
  if (!parsed.success) throw new TadoError('upstream', 'Unexpected token answer from tado');
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresInSeconds: parsed.data.expires_in,
  };
}
