import { createHash } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import type { DeviceAuthorization, TadoAuthClient, TadoTokens } from '../tado/auth.js';
import { isTadoError } from '../tado/errors.js';
import { type Home, TadoSession } from '../tado/session.js';
import type { Logger } from '../util/logger.js';
import { sendPassphrasePage } from './loginPage.js';
import { UsedTokens } from './replay.js';
import { fingerprint, type TokenSealer } from './sealer.js';

const CODE_TTL_SECONDS = 60;
const REQUEST_TTL_SECONDS = 15 * 60;
const MAX_REDIRECT_URIS = 5;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Our access tokens end this long before tado's, so clients refresh before tado says no. */
const ACCESS_MARGIN_SECONDS = 60;
const MIN_ACCESS_SECONDS = 30;
/** A refresh token presented again within this window gets the same answer (see #refreshes). */
const REFRESH_REPLAY_MS = 5 * 60 * 1000;

// Payloads inside sealed tokens. Short keys keep the tokens small.
const HomePayload = z.object({ i: z.number().int().positive(), n: z.string(), tz: z.string() });
const ClientPayload = z.object({
  r: z.array(z.string()).min(1),
  n: z.string().optional(),
  iat: z.number(),
});
const RequestPayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  st: z.string().optional(),
  n: z.string().optional(),
  exp: z.number(),
});
// A started device-code sign-in: the authorization request plus tado's device code.
const DevicePayload = RequestPayload.extend({
  dc: z.string(),
  uc: z.string(),
  url: z.string(),
  iv: z.number(),
});
// `sub`: tado account email. `at`/`atx`: tado access token and its expiry. `rt`: tado refresh
// token. `h`: tado X homes, recorded at sign-in.
const CodePayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  jti: z.string(),
  exp: z.number(),
  sub: z.string().min(1),
  at: z.string().min(1),
  atx: z.number(),
  rt: z.string().min(1),
  h: z.array(HomePayload),
});
const AccessPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  sub: z.string().min(1),
  at: z.string().min(1),
  h: z.array(HomePayload),
});
const RefreshPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  sub: z.string().min(1),
  rt: z.string().min(1),
  h: z.array(HomePayload),
});

export type AuthorizationRequest = z.infer<typeof RequestPayload>;
export type DeviceSignIn = z.infer<typeof DevicePayload>;

/**
 * How long an approved sign-in is kept, so a browser that lost the answer can ask again. Each time
 * it gets a fresh code with the same id, so only one of them can be redeemed.
 */
export const SIGN_IN_REPLAY_MS = 5 * 60 * 1000;

/** The result of a completed tado sign-in, ready to become an authorization code. */
export interface SignedIn {
  /** Random id shared by every code issued for this sign-in: one exchange uses them all up. */
  id: string;
  email: string;
  tokens: TadoTokens;
  /** When tado issued the tokens (ms since epoch). */
  issuedAt: number;
  homes: readonly Home[];
}

export interface TadoOAuthProviderOptions {
  sealer: TokenSealer;
  /** The MCP endpoint URL. Tokens are only for this resource. */
  resource: URL;
  /** Exact non-loopback redirect URIs clients may register. */
  redirectUris: readonly string[];
  tadoAuth: TadoAuthClient;
  /** True if this tado account may use the server (the ALLOWED_USERS check). */
  isAllowed: (email: string) => boolean;
  logger: Logger;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  now?: () => number;
}

/**
 * A stateless OAuth 2.1 authorization server for the MCP SDK's `mcpAuthRouter`.
 *
 * Nothing is stored. A registered client's id is its own sealed metadata; authorization codes and
 * tokens are sealed envelopes. Our access token carries tado's access token, and expires just
 * before it; our refresh token carries tado's refresh token. tado rotates refresh tokens (each
 * refresh revokes the old one), so every refresh here does exactly one tado refresh and hands the
 * client the new pair: tado's rotation is mirrored to the client one for one.
 */
export class TadoOAuthProvider implements OAuthServerProvider {
  readonly #sealer: TokenSealer;
  readonly #resource: string;
  readonly #redirectUris: readonly string[];
  readonly #tadoAuth: TadoAuthClient;
  readonly #isAllowed: (email: string) => boolean;
  readonly #logger: Logger;
  readonly #accessTtl: number;
  readonly #refreshTtl: number;
  readonly #now: () => number;
  readonly #used: UsedTokens;
  /**
   * Refreshes in flight or just finished, by a hash of the presented refresh token. Clients do
   * race refreshes (two conversations, a retried request); without this the second would send
   * tado a refresh token the first already spent, and the sign-in would end. Holds the issued
   * tokens for at most a few minutes, in memory.
   */
  readonly #refreshes = new Map<string, { until: number; result: Promise<OAuthTokens> }>();

  constructor(options: TadoOAuthProviderOptions) {
    this.#sealer = options.sealer;
    this.#resource = options.resource.href;
    this.#redirectUris = options.redirectUris;
    this.#tadoAuth = options.tadoAuth;
    this.#isAllowed = options.isAllowed;
    this.#logger = options.logger;
    this.#accessTtl = options.accessTokenTtlSeconds;
    this.#refreshTtl = options.refreshTokenTtlSeconds;
    this.#now = options.now ?? Date.now;
    this.#used = new UsedTokens({ now: this.#now });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.#client(clientId),
      registerClient: (client) => {
        const uris = client.redirect_uris;
        if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
          throw new InvalidClientMetadataError(`Register 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
        }
        for (const uri of uris) {
          if (!this.isAllowedRedirectUri(uri)) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri.slice(0, 200)}`);
          }
        }
        const name = client.client_name?.slice(0, 100);
        const iat = this.#seconds();
        const clientId = this.#sealer.seal('client', { r: uris, n: name, iat });
        // Every client is public: PKCE protects the code, and a secret derived from a stateless
        // id would protect nothing.
        return this.#clientInfo(clientId, { r: uris, n: name, iat });
      },
    };
  }

  /** Claude's hosted callback (and any configured extras) exactly, or any loopback port/path. */
  isAllowedRedirectUri(uri: string): boolean {
    if (this.#redirectUris.includes(uri)) return true;
    if (uri.length > 512 || !URL.canParse(uri)) return false;
    const url = new URL(uri);
    return (
      url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.username === '' &&
      url.password === '' &&
      url.hash === ''
    );
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.#checkResource(params.resource);
    if (params.codeChallenge.length < 43 || params.codeChallenge.length > 128) {
      throw new InvalidRequestError('code_challenge must be an S256 challenge');
    }
    const request: AuthorizationRequest = {
      cid: fingerprint(client.client_id),
      r: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state?.slice(0, 1024),
      n: client.client_name,
      exp: this.#seconds() + REQUEST_TTL_SECONDS,
    };
    sendPassphrasePage(res, 200, {
      request: this.#sealer.seal('request', request),
      redirectUri: request.r,
      clientName: request.n,
    });
    return Promise.resolve();
  }

  /** The pending authorization behind a sign-in form, or undefined if forged or expired. */
  openRequest(sealed: string): AuthorizationRequest | undefined {
    const parsed = RequestPayload.safeParse(this.#sealer.open('request', sealed));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return parsed.data;
  }

  /** Seal a started tado device sign-in. It lives as long as tado's device code. */
  sealDevice(request: AuthorizationRequest, device: DeviceAuthorization): string {
    const payload: DeviceSignIn = {
      ...request,
      exp: Math.min(request.exp, this.#seconds() + device.expiresInSeconds),
      dc: device.deviceCode,
      uc: device.userCode,
      url: device.verificationUrl,
      iv: device.intervalSeconds,
    };
    return this.#sealer.seal('device', payload);
  }

  /** A started device sign-in, or undefined if forged. Check `exp` yourself. */
  openDevice(sealed: string): DeviceSignIn | undefined {
    const parsed = DevicePayload.safeParse(this.#sealer.open('device', sealed));
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * After a successful sign-in: the redirect URL carrying a fresh authorization code. May be called
   * again for the same sign-in, for up to SIGN_IN_REPLAY_MS.
   */
  issueCode(request: AuthorizationRequest, signedIn: SignedIn, issuer: string): string {
    const code = this.#sealer.seal('code', {
      cid: request.cid,
      r: request.r,
      cc: request.cc,
      jti: signedIn.id,
      exp: this.#seconds() + CODE_TTL_SECONDS,
      sub: signedIn.email,
      at: signedIn.tokens.accessToken,
      atx: Math.floor(signedIn.issuedAt / 1000) + signedIn.tokens.expiresInSeconds,
      rt: signedIn.tokens.refreshToken,
      h: sealHomes(signedIn.homes),
    } satisfies z.infer<typeof CodePayload>);
    const url = new URL(request.r);
    url.searchParams.set('code', code);
    if (request.st !== undefined) url.searchParams.set('state', request.st);
    url.searchParams.set('iss', issuer);
    return url.href;
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return Promise.resolve(this.#openCode(client, authorizationCode).cc);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = this.#openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.r) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.#checkResource(resource);
    // Remember the id for longer than this code lasts: a later code for the same sign-in shares it.
    const usedUntil = this.#now() + SIGN_IN_REPLAY_MS + CODE_TTL_SECONDS * 1000;
    if (!this.#used.consume(code.jti, usedUntil)) {
      throw new InvalidGrantError('Authorization code has already been used');
    }
    return Promise.resolve(
      this.#issueTokens(code.cid, client.client_name, code.sub, code.h, {
        accessToken: code.at,
        accessExpiresAt: code.atx,
        refreshToken: code.rt,
      }),
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const parsed = RefreshPayload.safeParse(this.#sealer.open('refresh', refreshToken));
    if (!parsed.success) throw new InvalidGrantError('Invalid refresh token');
    const token = parsed.data;
    if (token.exp <= this.#seconds()) throw new InvalidGrantError('Refresh token has expired');
    if (token.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Refresh token was issued to another client');
    }
    this.#checkResource(resource);

    // Removing the account from ALLOWED_USERS ends its sign-in at the next refresh.
    if (!this.#isAllowed(token.sub)) {
      auditAuth(this.#logger, 'not_allowed', { client: token.cid });
      throw new InvalidGrantError('This account is not allowed on this server');
    }

    const key = createHash('sha256').update(refreshToken).digest('base64url');
    this.#sweepRefreshes();
    const pending = this.#refreshes.get(key);
    if (pending !== undefined) {
      this.#logger.info('oauth refresh repeated; reusing the result', { client: token.cid });
      return pending.result;
    }
    const result = this.#refresh(token, client.client_name);
    this.#refreshes.set(key, { until: this.#now() + REFRESH_REPLAY_MS, result });
    // A failure isn't worth repeating: let the next attempt ask tado again.
    result.catch(() => this.#refreshes.delete(key));
    return result;
  }

  async #refresh(
    token: z.infer<typeof RefreshPayload>,
    name: string | undefined,
  ): Promise<OAuthTokens> {
    let tokens: TadoTokens;
    try {
      tokens = await this.#tadoAuth.refresh(token.rt);
    } catch (error) {
      if (isTadoError(error, 'auth')) {
        auditAuth(this.#logger, 'refresh_failed', { client: token.cid });
        throw new InvalidGrantError(
          'tado ended this sign-in. Reconnect this server and approve the sign-in in tado again.',
        );
      }
      this.#logger.error('oauth refresh could not reach tado', { error });
      throw new ServerError('Could not reach tado to refresh the sign-in. Try again.');
    }
    auditAuth(this.#logger, 'refresh', { client: token.cid });
    return this.#issueTokens(token.cid, name, token.sub, token.h, {
      accessToken: tokens.accessToken,
      accessExpiresAt: this.#seconds() + tokens.expiresInSeconds,
      refreshToken: tokens.refreshToken,
    });
  }

  /** The tado session carried by a valid access token for this resource, or undefined. */
  sessionForAccessToken(token: string): TadoSession | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return new TadoSession(parsed.data.sub, parsed.data.at, openHomes(parsed.data.h));
  }

  /**
   * Which registered client holds this access token, for the audit log: the short fingerprint of
   * its (long, sealed) client id that tokens already carry, and the name it registered with.
   */
  clientForAccessToken(token: string): { id: string; name?: string } | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success) return undefined;
    const { cid, n } = parsed.data;
    return { id: cid, ...(n === undefined ? {} : { name: n }) };
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: parsed.data.cid,
      scopes: [],
      expiresAt: parsed.data.exp,
      resource: new URL(this.#resource),
    });
  }

  #issueTokens(
    cid: string,
    name: string | undefined,
    sub: string,
    homes: z.infer<typeof HomePayload>[],
    tado: { accessToken: string; accessExpiresAt: number; refreshToken: string },
  ): OAuthTokens {
    const now = this.#seconds();
    const accessExp = Math.max(
      now + MIN_ACCESS_SECONDS,
      Math.min(now + this.#accessTtl, tado.accessExpiresAt - ACCESS_MARGIN_SECONDS),
    );
    const n = name?.slice(0, 100);
    return {
      access_token: this.#sealer.seal('access', {
        cid,
        n,
        exp: accessExp,
        sub,
        at: tado.accessToken,
        h: homes,
      } satisfies z.infer<typeof AccessPayload>),
      token_type: 'Bearer',
      expires_in: accessExp - now,
      // tado's refresh token lasts 30 days from when it was issued, so ours does too.
      refresh_token: this.#sealer.seal('refresh', {
        cid,
        n,
        exp: now + this.#refreshTtl,
        sub,
        rt: tado.refreshToken,
        h: homes,
      } satisfies z.infer<typeof RefreshPayload>),
    };
  }

  #sweepRefreshes(): void {
    const now = this.#now();
    for (const [key, entry] of this.#refreshes) {
      if (entry.until <= now) this.#refreshes.delete(key);
    }
  }

  #openCode(client: OAuthClientInformationFull, sealed: string): z.infer<typeof CodePayload> {
    const parsed = CodePayload.safeParse(this.#sealer.open('code', sealed));
    if (!parsed.success) throw new InvalidGrantError('Invalid authorization code');
    if (parsed.data.exp <= this.#seconds()) {
      throw new InvalidGrantError('Authorization code has expired');
    }
    if (parsed.data.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Authorization code was issued to another client');
    }
    return parsed.data;
  }

  /**
   * RFC 8707 resource indicator. We protect one resource, so accept its URL or the bare origin
   * (some clients send that), with or without a trailing slash.
   */
  #checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const ours = new URL(this.#resource);
    const path = resource.pathname.replace(/\/$/, '');
    const sameOrigin =
      resource.origin === ours.origin && resource.search === '' && resource.hash === '';
    if (!sameOrigin || (path !== '' && path !== ours.pathname)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.#resource}`);
    }
  }

  #client(clientId: string): OAuthClientInformationFull | undefined {
    const parsed = ClientPayload.safeParse(this.#sealer.open('client', clientId));
    if (!parsed.success) return undefined;
    // A client registered with a redirect URI that's since been removed from config can't be used.
    if (!parsed.data.r.every((uri) => this.isAllowedRedirectUri(uri))) return undefined;
    return this.#clientInfo(clientId, parsed.data);
  }

  #clientInfo(clientId: string, payload: z.infer<typeof ClientPayload>) {
    return {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_name: payload.n,
      redirect_uris: payload.r,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    } satisfies OAuthClientInformationFull;
  }

  #seconds(): number {
    return Math.floor(this.#now() / 1000);
  }
}

function sealHomes(homes: readonly Home[]): z.infer<typeof HomePayload>[] {
  return homes.map((home) => ({ i: home.id, n: home.name, tz: home.timeZone }));
}

function openHomes(homes: z.infer<typeof HomePayload>[]): Home[] {
  return homes.map((home) => ({ id: home.i, name: home.n, timeZone: home.tz }));
}
