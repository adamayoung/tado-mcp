import { z } from 'zod';
import type { Logger } from '../util/logger.js';
import { TadoError } from './errors.js';
import type { QuotaTracker } from './quota.js';
import {
  TADO_ENERGY_URL,
  TADO_GRAPHQL_URL,
  TADO_HOPS_URL,
  TADO_MINDER_URL,
  TADO_MY_API_URL,
} from './urls.js';

const TIMEOUT_MS = 15_000;

/** tado's hardware line: `LINE_X` is tado X, `PRE_LINE_X` the older V3/V3+ range. */
export type HomeGeneration = 'LINE_X' | 'PRE_LINE_X' | (string & {});

export const MeResponse = z.object({
  email: z.string().min(1).max(320),
  homes: z.array(z.object({ id: z.number().int().positive(), name: z.string().max(200) })).max(50),
});
export type Me = z.infer<typeof MeResponse>;

export const HomeResponse = z.object({
  id: z.number().int().positive(),
  name: z.string().max(200),
  dateTimeZone: z.string().min(1).max(64),
  generation: z.string().max(32).optional(),
});
export type HomeDetails = z.infer<typeof HomeResponse>;

type Host = 'my' | 'hops' | 'minder' | 'energy' | 'graphql';

export type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const BASES: Record<Host, string> = {
  my: TADO_MY_API_URL,
  hops: TADO_HOPS_URL,
  minder: TADO_MINDER_URL,
  energy: TADO_ENERGY_URL,
  graphql: TADO_GRAPHQL_URL,
};

/**
 * Hosts whose answers drive the daily quota. Energy IQ and the app GraphQL API may have limits of
 * their own (unverified), so their headers and 429s neither block nor overwrite the tado quota.
 */
const QUOTA_HOSTS: ReadonlySet<Host> = new Set<Host>(['my', 'hops', 'minder']);

export interface TadoApiOptions {
  fetch: typeof fetch;
  /** tado access token for this request. Never logged. */
  accessToken: string;
  /** Opaque per-account key for quota tracking (a hash, not the email). */
  account: string;
  quota: QuotaTracker;
  logger: Logger;
}

/**
 * tado's REST API for one signed-in account. Every response's rate-limit headers go to the quota
 * tracker, and once tado says the quota is used up, calls stop until it refills instead of
 * spending more requests on 429s.
 */
export class TadoApi {
  readonly #fetch: typeof fetch;
  readonly #accessToken: string;
  readonly #account: string;
  readonly #quota: QuotaTracker;
  readonly #logger: Logger;

  constructor(options: TadoApiOptions) {
    this.#fetch = options.fetch;
    this.#accessToken = options.accessToken;
    this.#account = options.account;
    this.#quota = options.quota;
    this.#logger = options.logger;
  }

  /** The signed-in user: email and the homes they can see. */
  async getMe(): Promise<Me> {
    return parse(MeResponse, await this.get('my', 'me'));
  }

  async getHome(homeId: number): Promise<HomeDetails> {
    return parse(HomeResponse, await this.get('my', `homes/${id(homeId)}`));
  }

  /**
   * GET a JSON resource. `path` is relative to the host's base and built from validated ids; a
   * query string, if any, holds only values we built (dates), never user text.
   */
  async get(host: Host, path: string): Promise<unknown> {
    const body = await this.#request('GET', host, path);
    if (body === undefined) throw new TadoError('upstream', 'Unexpected answer from tado');
    return body;
  }

  /**
   * A write (POST, PUT, PATCH or DELETE) with an optional JSON body we built. Answers the parsed
   * JSON, or `undefined` when tado sends no body (204, or 200 with nothing). Writes are never
   * retried: a repeat could apply twice.
   */
  async send(method: WriteMethod, host: Host, path: string, body?: unknown): Promise<unknown> {
    return this.#request(method, host, path, body);
  }

  async #request(
    method: 'GET' | WriteMethod,
    host: Host,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const quotaHost = QUOTA_HOSTS.has(host);
    const blocked = quotaHost ? this.#quota.blockedForSeconds(this.#account) : 0;
    if (blocked > 0) {
      throw new TadoError('rate_limited', 'tado API quota used up', {
        retryAfterSeconds: blocked,
      });
    }
    const base = BASES[host];
    const url = new URL(path, base);
    if (!url.href.startsWith(base)) throw new TadoError('invalid', 'Bad tado path');

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#accessToken}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.#logger.warn('tado unreachable', { host, method, error });
      throw new TadoError('upstream', 'Could not reach tado');
    }
    if (quotaHost) this.#quota.record(this.#account, res.status, res.headers);
    this.#logger.debug('tado call', { host, method, status: res.status });

    if (res.ok) {
      const text = await res.text().catch(() => '');
      if (text.trim() === '') return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new TadoError('upstream', 'Unexpected answer from tado');
      }
    }
    switch (res.status) {
      case 401:
        throw new TadoError('auth', 'tado refused the sign-in');
      case 403:
        throw new TadoError('forbidden', 'tado refused access to this');
      case 404:
        throw new TadoError('not_found', 'tado has no such item');
      case 429:
        throw new TadoError('rate_limited', 'tado API quota used up', {
          retryAfterSeconds: quotaHost ? this.#quota.blockedForSeconds(this.#account) : undefined,
          dailyQuota: quotaHost,
        });
      default:
        this.#logger.warn('tado call failed', { host, method, status: res.status });
        if (res.status >= 400 && res.status < 500) {
          throw new TadoError('rejected', 'tado refused the request', { status: res.status });
        }
        throw new TadoError('upstream', 'tado could not answer');
    }
  }

  toJSON(): string {
    return '[TadoApi]';
  }
}

/** A tado id, checked before it goes into a URL path. */
export function id(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TadoError('invalid', 'Bad id');
  return String(value);
}

const OPAQUE_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * A tado id that is a string (Energy IQ tariff and meter-reading ids are UUIDs; some clients see
 * numbers), checked before it goes into a URL path: letters, digits and hyphens only.
 */
export function opaqueId(value: string): string {
  if (!OPAQUE_ID.test(value)) throw new TadoError('invalid', 'Bad id');
  return value;
}

/** A tado device serial number (e.g. `VA` and digits), checked before it goes into a URL path. */
export function serial(value: string): string {
  if (!/^[A-Z0-9]{4,32}$/.test(value)) throw new TadoError('invalid', 'Bad serial number');
  return value;
}

/** Validate a tado answer; a shape we do not expect is an upstream failure. */
export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new TadoError('upstream', 'Unexpected answer from tado');
  return parsed.data;
}
