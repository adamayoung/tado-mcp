/**
 * tado's daily API quota, as its response headers report it:
 *
 *   ratelimit-policy: "perday";q=20000;w=86400
 *   ratelimit:        "perday";r=17833        (r = remaining, t = seconds until it refills)
 *
 * The quota is per account (100 a day, or 20,000 with a tado subscription) and shared with every
 * other app on the account, so the remaining count can drop by more than our own calls.
 */
export interface RateLimitHeaders {
  limit?: number;
  windowSeconds?: number;
  remaining?: number;
  refillSeconds?: number;
}

/** What we last learned about one account's quota. */
export interface QuotaSnapshot extends RateLimitHeaders {
  /** When the headers were read (ms since epoch). */
  observedAt: number;
  /** Set after a 429: no tado calls until then (ms since epoch). */
  blockedUntil?: number;
  /** tado calls this server made for the account since it started. */
  callsSinceStart: number;
}

function param(value: string | null, name: string): number | undefined {
  if (value === null) return undefined;
  const match = new RegExp(`(?:^|;)\\s*${name}=(\\d+)`).exec(value);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

export function parseRateLimit(headers: Headers): RateLimitHeaders {
  const policy = headers.get('ratelimit-policy');
  const current = headers.get('ratelimit');
  const out: RateLimitHeaders = {};
  const limit = param(policy, 'q');
  const windowSeconds = param(policy, 'w');
  const remaining = param(current, 'r');
  const refillSeconds = param(current, 't');
  if (limit !== undefined) out.limit = limit;
  if (windowSeconds !== undefined) out.windowSeconds = windowSeconds;
  if (remaining !== undefined) out.remaining = remaining;
  if (refillSeconds !== undefined) out.refillSeconds = refillSeconds;
  return out;
}

/**
 * Per-account quota state, in memory. Keyed by an opaque account key (a hash, never the email).
 * A restart forgets it; until the next tado call the remaining count is unknown.
 */
export class QuotaTracker {
  readonly #accounts = new Map<string, QuotaSnapshot>();
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(options: { now?: () => number; maxEntries?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 100;
  }

  /** Record one tado response for the account. */
  record(account: string, status: number, headers: Headers): void {
    const previous = this.#accounts.get(account);
    const parsed = parseRateLimit(headers);
    const now = this.#now();
    const next: QuotaSnapshot = {
      ...previous,
      ...parsed,
      observedAt: now,
      callsSinceStart: (previous?.callsSinceStart ?? 0) + 1,
    };
    // Headers without a refill time mean the window isn't exhausted: drop a stale one.
    if (parsed.remaining !== undefined && parsed.refillSeconds === undefined) {
      delete next.refillSeconds;
    }
    if (status === 429 || parsed.remaining === 0) {
      next.blockedUntil = now + (parsed.refillSeconds ?? 60) * 1000;
    } else {
      delete next.blockedUntil;
    }
    if (!this.#accounts.has(account) && this.#accounts.size >= this.#maxEntries) {
      const oldest = this.#accounts.keys().next();
      if (oldest.done !== true) this.#accounts.delete(oldest.value);
    }
    this.#accounts.set(account, next);
  }

  get(account: string): QuotaSnapshot | undefined {
    const snapshot = this.#accounts.get(account);
    return snapshot === undefined ? undefined : { ...snapshot };
  }

  /** Seconds until tado calls may resume, or 0 when they may go ahead. */
  blockedForSeconds(account: string): number {
    const until = this.#accounts.get(account)?.blockedUntil;
    if (until === undefined) return 0;
    return Math.max(0, Math.ceil((until - this.#now()) / 1000));
  }
}
