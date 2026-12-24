import { randomUUID } from 'node:crypto';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  isLegacyRequest,
  type McpServer,
  type SdkLogger,
} from '@modelcontextprotocol/server';
import { hostHeaderValidation } from '@modelcontextprotocol/express';
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import { allowList } from '../auth/allowList.js';
import { ToolCallLimiter } from '../auth/callLimiter.js';
import { type AuthLocals, mcpAuth, sendJsonRpcError } from '../auth/middleware.js';
import { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { Config } from '../config.js';
import type { ToolContext } from '../mcp/context.js';
import { createMcpServer } from '../mcp/server.js';
import { createOAuthServer } from '../oauth/router.js';
import { TadoApi } from '../tado/api.js';
import { TadoAuthClient } from '../tado/auth.js';
import { TadoCache } from '../tado/cache.js';
import { QuotaTracker } from '../tado/quota.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

export interface AppDependencies {
  logger: Logger;
  toolModules?: readonly ToolModule[];
  /** `fetch` for every tado call. Defaults to the global one. */
  fetch?: typeof fetch;
  limiter?: FailedAuthLimiter;
  /** Clock for OAuth token expiry and quota, injectable for tests. */
  now?: () => number;
  /** Per-account tool call limits. Defaults to one built from the config. */
  callLimiter?: ToolCallLimiter;
  quota?: QuotaTracker;
  cache?: TadoCache;
}

export function createApp(config: Config, deps: AppDependencies): Express {
  const { logger } = deps;
  const toolModules = deps.toolModules ?? defaultToolModules;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const quota = deps.quota ?? new QuotaTracker({ now: deps.now });
  const cache = deps.cache ?? new TadoCache({ now: deps.now });
  const isAllowed = allowList(config.allowedUsers);
  const limiter =
    deps.limiter ??
    new FailedAuthLimiter({ limit: config.authFailureLimit, windowMs: config.authFailureWindowMs });

  const callLimiter =
    deps.callLimiter ??
    new ToolCallLimiter({
      windows: [
        { limit: config.callLimits.perMinute, windowMs: 60_000 },
        { limit: config.callLimits.perHour, windowMs: 3_600_000 },
      ],
    });

  const app = express();
  app.disable('x-powered-by');
  // Who may set X-Forwarded-For: a proxy on this machine by default, or N hops (TRUST_PROXY=1
  // behind Azure App Service's front end).
  app.set('trust proxy', config.trustProxy);

  // Request log: method, path, status, timing, IP. Never headers, bodies or query strings.
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('request', {
        method: req.method,
        // originalUrl: req.path is rewritten by routers. Drop the query string.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    // GIT_SHA is baked into the image, so a deploy can tell the new container is the live one.
    const revision = process.env.GIT_SHA;
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      ...(revision === undefined || revision === '' ? {} : { revision }),
    });
  });

  const oauth = createOAuthServer({
    config: config.oauth,
    tadoAuth: new TadoAuthClient({ fetch: fetchImpl, clientId: config.tadoClientId, logger }),
    fetch: fetchImpl,
    quota,
    isAllowed,
    limiter,
    logger,
    now: deps.now,
  });
  app.use(oauth.router);

  const mcp = express.Router();
  if (config.allowedHosts.length > 0) {
    mcp.use(hostHeaderValidation([...config.allowedHosts]));
  }
  mcp.post(
    '/',
    mcpAuth({
      isAllowed,
      logger,
      bearer: {
        sessionFor: (token) => oauth.provider.sessionForAccessToken(token),
        clientFor: (token) => oauth.provider.clientForAccessToken(token),
        resourceMetadataUrl: oauth.resourceMetadataUrl,
      },
    }),
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response<unknown, AuthLocals>) => {
      const requestLogger = logger.child({ requestId: randomUUID() });
      const { session, client } = res.locals;
      const context: ToolContext = {
        session,
        tado: new TadoApi({
          fetch: fetchImpl,
          accessToken: session.accessToken,
          account: session.accountKey,
          quota,
          logger: requestLogger,
        }),
        cache,
        quota,
        logger: requestLogger,
        client,
      };

      // Stateless: a fresh server per request, so tokens never outlive it.
      const newServer = () => createMcpServer(context, toolModules, { limiter: callLimiter });

      let legacy: boolean;
      try {
        legacy = await isLegacy(req);
      } catch (error) {
        // A Host header that makes no valid URL. The message quotes the URL, so don't log it.
        const errorName = error instanceof Error ? error.name : 'unknown';
        requestLogger.warn('mcp request unreadable', { errorName });
        sendJsonRpcError(res, 400, -32600, 'Bad request');
        return;
      }

      try {
        if (!legacy) {
          await serveModern(newServer, requestLogger)(req, res, req.body);
          return;
        }

        const server = newServer();
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on('close', () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error('mcp request failed', { error });
        if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    },
  );
  mcp.all('/', (_req, res) => {
    // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
    res.setHeader('Allow', 'POST');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  app.use('/mcp', mcp);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = httpStatusOf(error);
    if (status === 400 || status === 413) {
      sendJsonRpcError(res, status, -32700, status === 413 ? 'Request too large' : 'Parse error');
      return;
    }
    logger.error('unhandled error', { error });
    if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
  };
  app.use(onError);

  return app;
}

/** True for a request in a 2025 protocol version, or with no JSON body (the transport refuses it). */
async function isLegacy(req: Request): Promise<boolean> {
  return req.body === undefined || (await isLegacyRequest(await toWebRequest(req, req.body)));
}

/**
 * Serves one request on protocol 2026-07-28, where every request describes itself. 2025 clients
 * keep the transport above instead of the SDK's built-in fallback, which would answer them with
 * event streams rather than JSON.
 */
function serveModern(newServer: () => McpServer, logger: Logger) {
  // The SDK's messages can quote headers and arguments, so log only what kind of error it was.
  const onerror = (error: Error) => {
    const code = 'code' in error ? error.code : undefined;
    logger.warn('mcp request refused', {
      errorName: error.name,
      ...(typeof code === 'number' || typeof code === 'string' ? { code } : {}),
    });
  };
  const sdkLogger: SdkLogger = { warn: () => logger.warn('mcp sdk warning') };
  return toNodeHandler(
    createMcpHandler(newServer, { legacy: 'reject', onerror, logger: sdkLogger }),
    { onerror },
  );
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (typeof error.status === 'number') return error.status;
  }
  return undefined;
}
