import type { CallerClient } from '../audit/audit.js';
import type { TadoApi } from '../tado/api.js';
import type { TadoCache } from '../tado/cache.js';
import type { QuotaTracker } from '../tado/quota.js';
import type { TadoSession } from '../tado/session.js';
import type { Logger } from '../util/logger.js';

/**
 * Everything a tool handler needs about the current request. A new context (and a new MCP server)
 * is built for every HTTP request, so nothing here outlives the request that carried it, except
 * the shared quota tracker and cache, which hold counts and tado data only.
 */
export interface ToolContext {
  /** Which account and homes. Never log the email or token. */
  readonly session: TadoSession;
  /** tado's API, already bound to this session's access token. */
  readonly tado: TadoApi;
  /** Shared cache of tado answers (no tokens); use `cached()` from tools/shared.ts. */
  readonly cache: TadoCache;
  /** tado's daily API quota per account, from its response headers. */
  readonly quota: QuotaTracker;
  /** Request-scoped logger (already tagged with a request id). */
  readonly logger: Logger;
  /** Which OAuth client is calling, for the audit log. Unknown when left out. */
  readonly client?: CallerClient;
}
