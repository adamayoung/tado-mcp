import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import {
  createOAuthMetadata,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { clientKey } from '../auth/middleware.js';
import type { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { OAuthConfig } from '../config.js';
import { MeResponse, TadoApi } from '../tado/api.js';
import type { TadoAuthClient, TadoTokens } from '../tado/auth.js';
import { isTadoError } from '../tado/errors.js';
import { QuotaTracker } from '../tado/quota.js';
import { accountKey, type Home } from '../tado/session.js';
import type { Logger } from '../util/logger.js';
import { sendApprovePage, sendMessagePage, sendPassphrasePage } from './loginPage.js';
import {
  type DeviceSignIn,
  SIGN_IN_REPLAY_MS,
  type SignedIn,
  TadoOAuthProvider,
} from './provider.js';
import { randomId, TokenSealer } from './sealer.js';

const RESOURCE_NAME = 'tado smart heating';
/** Homes checked at sign-in: one tado call each, so keep it bounded. */
const MAX_HOMES = 10;

export interface OAuthServer {
  /** Mount at the app root: metadata, /register, /authorize, /login and /token. */
  router: Router;
  provider: TadoOAuthProvider;
  /** URL of the RFC 9728 protected resource metadata, for `WWW-Authenticate` on /mcp. */
  resourceMetadataUrl: string;
}

export interface OAuthServerOptions {
  config: OAuthConfig;
  tadoAuth: TadoAuthClient;
  /** `fetch` for the tado calls made at sign-in (`/me`, home details). */
  fetch: typeof fetch;
  /** Shared quota tracker, so home lookups at sign-in count too. */
  quota: QuotaTracker;
  isAllowed: (email: string) => boolean;
  limiter: FailedAuthLimiter;
  logger: Logger;
  now?: () => number;
}

const PassphraseForm = z.object({
  request: z.string().min(1).max(4096),
  passphrase: z.string().max(256).default(''),
});

const DeviceForm = z.object({ device: z.string().min(1).max(8192) });

/**
 * The server's own OAuth 2.1 authorization server. Sign-in has two steps on our page: the
 * server's sign-in passphrase, then tado's device-code flow, where the user approves the sign-in
 * on tado's own site. We then hand the client sealed tokens that carry tado's tokens. The MCP
 * SDK's router supplies the standard endpoints and metadata.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, tadoAuth, isAllowed, limiter, logger } = options;
  const issuer = new URL(config.publicUrl.origin);
  const resource = new URL('/mcp', issuer);

  const provider = new TadoOAuthProvider({
    sealer: new TokenSealer(config.tokenKey),
    resource,
    redirectUris: config.redirectUris,
    tadoAuth,
    isAllowed,
    logger,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    now: options.now,
  });

  // express-rate-limit, keyed the same way as our own limiter (App Service appends ports to IPs).
  const rateLimit = (limit: number) => ({
    limit,
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req: Request) => clientKey(req),
    validate: false,
  });

  const metadata = createOAuthMetadata({ provider, issuerUrl: issuer });

  const router = Router();
  // RFC 9207: we send `iss` on every authorization response (see withIssuer), and say so. ChatGPT
  // only uses its stable callback URL for servers that do. Served ahead of the SDK's copy.
  router.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({ ...metadata, authorization_response_iss_parameter_supported: true }),
  );
  router.use('/authorize', withIssuer(issuer.href));
  router.use('/token', basicClientAuth);
  const loginDeps: LoginDeps = {
    provider,
    tadoAuth,
    fetch: options.fetch,
    quota: options.quota,
    passphrase: digest(config.signInPassphrase),
    isAllowed,
    limiter,
    logger,
    issuer: issuer.href,
    now: options.now ?? Date.now,
    lastPoll: new Map(),
    checks: new Map(),
  };
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  router.post('/login', form, passphraseHandler(loginDeps));
  router.post('/login/poll', form, pollHandler(loginDeps));
  router.post('/login/complete', form, completeHandler(loginDeps));
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: RESOURCE_NAME,
      authorizationOptions: { rateLimit: rateLimit(100) },
      tokenOptions: { rateLimit: rateLimit(100) },
      clientRegistrationOptions: { rateLimit: rateLimit(30), clientIdGeneration: false },
    }),
  );
  // Clients that ignore the WWW-Authenticate pointer probe the root path too.
  router.use(
    '/.well-known/oauth-protected-resource',
    metadataHandler({
      resource: resource.href,
      authorization_servers: [metadata.issuer],
      resource_name: RESOURCE_NAME,
    }),
  );

  return {
    router,
    provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuer).href,
  };
}

/**
 * The SDK's /authorize sends error redirects without `iss`. RFC 9207 wants it on every response,
 * so add it to any redirect that lacks it.
 */
function withIssuer(issuer: string): RequestHandler {
  return (_req, res, next) => {
    const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
    res.redirect = ((status: number, url: string) => {
      if (URL.canParse(url)) {
        const target = new URL(url);
        if (!target.searchParams.has('iss')) target.searchParams.set('iss', issuer);
        url = target.href;
      }
      redirect(status, url);
    }) as Response['redirect'];
    next();
  };
}

/**
 * Accept `client_secret_basic`-style client authentication at /token. Our clients are public, so
 * there is no secret to check, but some clients put the client_id in a Basic header rather than
 * the form body, where the SDK looks for it. Copy it across.
 */
const basicClientAuth: RequestHandler = (req, res, next) => {
  express.urlencoded({ extended: false, limit: '64kb' })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      next(error);
      return;
    }
    const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
      req.headers.authorization ?? '',
    );
    const body: unknown = req.body;
    if (match?.[1] !== undefined && typeof body === 'object' && body !== null) {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      let clientId = '';
      try {
        clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
      } catch {
        // Malformed escapes: leave the body alone and let the SDK reject the request.
      }
      const form = body as Record<string, unknown>;
      if (clientId !== '' && form.client_id === undefined) form.client_id = clientId;
    }
    next();
  });
};

interface LoginDeps {
  provider: TadoOAuthProvider;
  tadoAuth: TadoAuthClient;
  fetch: typeof fetch;
  quota: QuotaTracker;
  /** SHA-256 of the sign-in passphrase, compared in constant time. */
  passphrase: Buffer;
  isAllowed: (email: string) => boolean;
  limiter: FailedAuthLimiter;
  logger: Logger;
  issuer: string;
  now: () => number;
  /** When each device code was last checked with tado (by hash), to honour tado's interval. */
  lastPoll: Map<string, number>;
  /**
   * Checks in flight or finished, by the same hash. tado gives the tokens for a device code only
   * once, so if the browser loses our answer (a dropped connection, a phone app put in the
   * background) or two checks race, the next one gets the same result. Holds the tado tokens for
   * at most a few minutes, in memory.
   */
  checks: Map<string, { until: number; result: Promise<CheckResult> }>;
}

type Pending = { kind: 'pending'; interval: number };
type Failed = { kind: 'failed'; status: number; title: string; message: string };
type CheckResult = Pending | Failed | { kind: 'approved'; signedIn: SignedIn };

type Outcome = Pending | Failed | { kind: 'done'; redirect: string };

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

const expired = (res: Response) =>
  sendMessagePage(
    res,
    400,
    'Sign-in link expired',
    'Go back to the app you were connecting and start again.',
  );

/** The same answer for a declined, refused or not-allowed account, so none is revealed. */
const REFUSED: Failed = {
  kind: 'failed',
  status: 403,
  title: 'Sign-in failed',
  message: "This server didn't accept that tado sign-in. Go back to your app to start again.",
};

/** POST /login: check the passphrase, then start tado's device-code sign-in. */
function passphraseHandler(deps: LoginDeps): RequestHandler {
  const { provider, tadoAuth, limiter, logger } = deps;

  return async (req: Request, res: Response) => {
    const key = clientKey(req);
    const retryAfterMs = limiter.retryAfterMs(key);
    if (retryAfterMs > 0) {
      auditAuth(logger, 'login_rate_limited', { ip: key });
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      sendMessagePage(res, 429, 'Too many attempts', 'Wait a few minutes, then try again.');
      return;
    }

    const form = PassphraseForm.safeParse(req.body);
    const request = form.success ? provider.openRequest(form.data.request) : undefined;
    if (!form.success || request === undefined) {
      expired(res);
      return;
    }

    if (!timingSafeEqual(digest(form.data.passphrase), deps.passphrase)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_failed', { ip: key, step: 'passphrase' });
      sendPassphrasePage(res, 401, {
        request: form.data.request,
        redirectUri: request.r,
        clientName: request.n,
        error: "That passphrase isn't right.",
      });
      return;
    }

    let device;
    try {
      device = await tadoAuth.startDeviceAuthorization();
    } catch (error) {
      logger.error('oauth login could not start tado sign-in', { error });
      sendMessagePage(res, 502, "Couldn't reach tado", 'Try again in a minute.');
      return;
    }
    auditAuth(logger, 'login_started', { ip: key, client: request.cid });
    sendApprovePage(res, 200, {
      device: provider.sealDevice(request, device),
      userCode: device.userCode,
      verificationUrl: device.verificationUrl,
      intervalSeconds: device.intervalSeconds,
      redirectUri: request.r,
      clientName: request.n,
    });
  };
}

/** POST /login/poll: the approve page's background check. Answers JSON. */
function pollHandler(deps: LoginDeps): RequestHandler {
  return async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const form = DeviceForm.safeParse(req.body);
    const device = form.success ? deps.provider.openDevice(form.data.device) : undefined;
    if (device === undefined) {
      res.status(400).json({ status: 'failed', message: 'Sign-in link expired. Start again.' });
      return;
    }
    const outcome = await checkDevice(deps, device, clientKey(req));
    switch (outcome.kind) {
      case 'pending':
        res.json({ status: 'pending', interval: outcome.interval });
        return;
      case 'done':
        res.json({ status: 'done', redirect: outcome.redirect });
        return;
      case 'failed':
        res.status(outcome.status).json({ status: 'failed', message: outcome.message });
    }
  };
}

/** POST /login/complete: the "I've approved it" button, for browsers without the script. */
function completeHandler(deps: LoginDeps): RequestHandler {
  return async (req: Request, res: Response) => {
    const form = DeviceForm.safeParse(req.body);
    const device = form.success ? deps.provider.openDevice(form.data.device) : undefined;
    if (!form.success || device === undefined) {
      expired(res);
      return;
    }
    const outcome = await checkDevice(deps, device, clientKey(req));
    switch (outcome.kind) {
      case 'pending':
        sendApprovePage(res, 200, {
          device: form.data.device,
          userCode: device.uc,
          verificationUrl: device.url,
          intervalSeconds: outcome.interval,
          redirectUri: device.r,
          clientName: device.n,
          error: "tado hasn't confirmed it yet. Approve it in tado, then try again.",
        });
        return;
      case 'done':
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.redirect(303, outcome.redirect);
        return;
      case 'failed':
        sendMessagePage(res, outcome.status, outcome.title, outcome.message);
    }
  };
}

/** Whether the sign-in is approved yet; if so, the redirect that takes it back to the client. */
async function checkDevice(deps: LoginDeps, device: DeviceSignIn, ip: string): Promise<Outcome> {
  const { provider, checks, issuer } = deps;
  const key = createHash('sha256').update(device.dc).digest('base64url');
  const now = deps.now();
  for (const [entry, { until }] of checks) if (until <= now) checks.delete(entry);

  let result = checks.get(key)?.result;
  if (result === undefined) {
    result = askTado(deps, device, key, ip);
    checks.set(key, { until: now + SIGN_IN_REPLAY_MS, result });
    // Still waiting (or it threw): the next check asks tado again.
    const forget = () => checks.delete(key);
    result.then((settled) => settled.kind === 'pending' && forget(), forget);
  }
  const settled = await result;
  if (settled.kind !== 'approved') return settled;
  // A fresh code each time: the one that got lost may have expired since.
  return { kind: 'done', redirect: provider.issueCode(device, settled.signedIn, issuer) };
}

/** Ask tado (at most once per interval) whether the device code was approved, and finish. */
async function askTado(
  deps: LoginDeps,
  device: DeviceSignIn,
  key: string,
  ip: string,
): Promise<CheckResult> {
  const { tadoAuth, logger, lastPoll } = deps;
  const now = deps.now();
  if (device.exp * 1000 <= now) {
    return {
      kind: 'failed',
      status: 400,
      title: 'Sign-in expired',
      message: 'The code expired before it was approved. Go back to your app and start again.',
    };
  }

  const last = lastPoll.get(key);
  if (last !== undefined && now - last < device.iv * 1000) {
    return { kind: 'pending', interval: device.iv };
  }
  if (lastPoll.size >= 1000) {
    for (const [entry, at] of lastPoll) if (now - at > 15 * 60 * 1000) lastPoll.delete(entry);
    if (lastPoll.size >= 1000) lastPoll.clear();
  }
  lastPoll.set(key, now);

  let poll;
  try {
    poll = await tadoAuth.pollDeviceToken(device.dc);
  } catch (error) {
    logger.warn('oauth login could not check tado sign-in', { error });
    return { kind: 'pending', interval: device.iv * 2 };
  }
  switch (poll.status) {
    case 'pending':
      return { kind: 'pending', interval: device.iv };
    case 'slow_down':
      return { kind: 'pending', interval: device.iv + 5 };
    case 'denied':
      auditAuth(logger, 'login_failed', { ip, step: 'declined' });
      return REFUSED;
    case 'expired':
      return {
        kind: 'failed',
        status: 400,
        title: 'Sign-in expired',
        message: 'The code expired before it was approved. Go back to your app and start again.',
      };
    case 'ok':
      return finishSignIn(deps, device, poll.tokens, ip);
  }
}

/** tado approved: check the account is allowed and record its tado X homes. */
async function finishSignIn(
  deps: LoginDeps,
  device: DeviceSignIn,
  tokens: TadoTokens,
  ip: string,
): Promise<CheckResult> {
  const { isAllowed, limiter, logger } = deps;
  const issuedAt = deps.now();
  const unreachable: Failed = {
    kind: 'failed',
    status: 502,
    title: "Couldn't reach tado",
    message: "tado approved the sign-in, but its account details didn't load. Start again.",
  };

  let email: string;
  let homes: Home[];
  try {
    // Whose quota this call spends isn't known until it answers, so it gets a tracker of its own: in
    // the shared one, an account that had run out would block every other account's sign-in.
    const ownQuota = new QuotaTracker({ now: deps.now });
    const signInApi = api(deps, tokens.accessToken, 'sign-in', ownQuota);
    const me = MeResponse.parse(await signInApi.get('my', 'me'));
    email = me.email.trim().toLowerCase();
    if (!isAllowed(email)) {
      limiter.recordFailure(ip);
      auditAuth(logger, 'login_not_allowed', { ip });
      return REFUSED;
    }
    const accountApi = api(deps, tokens.accessToken, accountKey(email), deps.quota);
    homes = [];
    for (const home of me.homes.slice(0, MAX_HOMES)) {
      const details = await accountApi.getHome(home.id);
      if (details.generation === 'LINE_X') {
        homes.push({ id: details.id, name: details.name, timeZone: details.dateTimeZone });
      }
    }
  } catch (error) {
    logger.error('oauth login could not load the tado account', {
      error,
      kind: isTadoError(error) ? error.kind : undefined,
    });
    return unreachable;
  }

  if (homes.length === 0) {
    auditAuth(logger, 'login_failed', { ip, step: 'no_tado_x_home' });
    return {
      kind: 'failed',
      status: 400,
      title: 'No tado X home',
      message: 'This server works with tado X homes, and this tado account has none.',
    };
  }

  auditAuth(logger, 'login', { ip, client: device.cid });
  return { kind: 'approved', signedIn: { id: randomId(), email, tokens, issuedAt, homes } };
}

function api(deps: LoginDeps, accessToken: string, account: string, quota: QuotaTracker): TadoApi {
  return new TadoApi({
    fetch: deps.fetch,
    accessToken,
    account,
    quota,
    logger: deps.logger,
  });
}
