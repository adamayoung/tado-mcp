import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CallerClient } from '../audit/audit.js';
import { auditAuth } from '../audit/audit.js';
import type { TadoSession } from '../tado/session.js';
import type { Logger } from '../util/logger.js';

/** Per-request values set by `mcpAuth` on `res.locals`. */
export interface AuthLocals {
  session: TadoSession;
  clientKey: string;
  /** Who is calling, for the audit log. */
  client: CallerClient;
}

/** Bearer token support for /mcp. */
export interface BearerAuth {
  /** The tado session sealed in a valid access token, or undefined. */
  sessionFor(token: string): TadoSession | undefined;
  /** The OAuth client a valid access token was issued to (fingerprint and name). */
  clientFor?(token: string): { id: string; name?: string } | undefined;
  /** RFC 9728 metadata URL that `WWW-Authenticate` points clients at. */
  resourceMetadataUrl: string;
}

export interface McpAuthOptions {
  /** True if this tado account may use the server (the ALLOWED_USERS check). */
  isAllowed: (email: string) => boolean;
  logger: Logger;
  bearer: BearerAuth;
}

/** Key used for rate limiting. `trust proxy` decides whether X-Forwarded-For is honoured. */
export function clientKey(req: Request): string {
  return stripPort(req.ip ?? req.socket.remoteAddress ?? 'unknown');
}

/**
 * Azure App Service's front end writes X-Forwarded-For as `ip:port`, and the port changes per
 * connection. Drop it so every request from one client shares a rate-limit bucket.
 */
export function stripPort(address: string): string {
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(address)?.[1];
  if (ipv4 !== undefined) return ipv4;
  const ipv6 = /^\[([^\]]+)\](?::\d+)?$/.exec(address)?.[1];
  return ipv6 ?? address;
}

/**
 * Express middleware that puts the caller's tado session on `res.locals` for this request only.
 * It comes from a bearer access token this server issued; there is no other way in, because tado
 * tokens rotate and can't be sent as a fixed header. Runs before the body is parsed, so
 * unauthenticated requests cost almost nothing.
 */
export function mcpAuth(options: McpAuthOptions): RequestHandler {
  const { isAllowed, logger, bearer } = options;

  const challenge = (res: Response, error?: string) => {
    const detail = error === undefined ? '' : `error="${error}", `;
    res.setHeader(
      'WWW-Authenticate',
      `Bearer ${detail}resource_metadata="${bearer.resourceMetadataUrl}"`,
    );
    sendJsonRpcError(res, 401, -32001, 'Authentication required');
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const key = clientKey(req);
    // Tokens are sealed with the server key, so there's nothing to guess and no per-IP limit to
    // apply (all Claude.ai traffic shares Anthropic's IPs).
    const token = parseBearer(req.headers.authorization);
    if (token === undefined) {
      challenge(res);
      return;
    }
    const session = bearer.sessionFor(token);
    if (session === undefined) {
      logger.info('auth rejected', { ip: key, reason: 'invalid_token' });
      challenge(res, 'invalid_token');
      return;
    }
    if (!isAllowed(session.email)) {
      auditAuth(logger, 'not_allowed', { ip: key });
      sendJsonRpcError(res, 403, -32003, 'This account is not allowed on this server');
      return;
    }
    const locals: AuthLocals = {
      session,
      clientKey: key,
      client: { auth: 'oauth', ...bearer.clientFor?.(token) },
    };
    Object.assign(res.locals, locals);
    next();
  };
}

function parseBearer(header: string | undefined): string | undefined {
  return /^Bearer[ \t]+([A-Za-z0-9._~+/-]+=*)[ \t]*$/i.exec(header?.trim() ?? '')?.[1];
}

export function sendJsonRpcError(res: Response, status: number, code: number, message: string) {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}
