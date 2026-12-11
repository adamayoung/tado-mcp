import { isTadoError } from './errors.js';

/**
 * What kind of tado data an entry holds. Each kind has a lifetime for the standard quota (100
 * calls a day) and a shorter one for a tado subscription (20,000 a day).
 */
export type CacheKind =
  | 'topology' // rooms and devices, battery and connection state
  | 'roomState' // every room's temperature, humidity, target, heating power (one call)
  | 'presence' // home or away
  | 'weather'
  | 'airComfort'
  | 'phones' // mobile devices at home
  | 'hotWater'
  | 'schedule' // one room's weekly schedule
  | 'awaySettings' // one room's away temperature: changed by hand, rarely
  | 'holidayMode' // the home's holiday period: changed by hand, rarely
  | 'homeSettings' // home features, flow temperature: changed rarely
  | 'heatingTime'
  | 'energy' // Energy IQ tariffs and meter readings: change only when the user edits them
  | 'dayReportRecent' // today or yesterday: still changing
  | 'dayReportPast'; // two or more days old: final

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Lifetimes in ms: [standard quota, subscription quota]. */
export const LIFETIMES: Record<CacheKind, readonly [number, number]> = {
  topology: [24 * HOUR, 6 * HOUR],
  roomState: [15 * MINUTE, 2 * MINUTE],
  presence: [15 * MINUTE, 2 * MINUTE],
  weather: [60 * MINUTE, 15 * MINUTE],
  airComfort: [60 * MINUTE, 15 * MINUTE],
  phones: [60 * MINUTE, 15 * MINUTE],
  hotWater: [15 * MINUTE, 2 * MINUTE],
  schedule: [24 * HOUR, 6 * HOUR],
  awaySettings: [24 * HOUR, 6 * HOUR],
  holidayMode: [60 * MINUTE, 15 * MINUTE],
  homeSettings: [24 * HOUR, 6 * HOUR],
  heatingTime: [60 * MINUTE, 15 * MINUTE],
  energy: [24 * HOUR, 6 * HOUR],
  dayReportRecent: [30 * MINUTE, 15 * MINUTE],
  dayReportPast: [30 * 24 * HOUR, 30 * 24 * HOUR],
};

/** A daily limit at or above this is a tado subscription (Auto-Assist). */
export const SUBSCRIPTION_QUOTA = 20_000;

export interface Cached<T> {
  value: T;
  /** When the value was fetched from tado (ms since epoch). */
  asOf: number;
  /** True when no tado call was made for this answer. */
  fromCache: boolean;
  /** True when the value is past its lifetime but tado couldn't be asked (quota used up). */
  stale: boolean;
}

export interface CacheGet<T> {
  /** Opaque account key (a hash). Entries never cross accounts. */
  account: string;
  kind: CacheKind;
  /** Identifies the data within the account, e.g. `rooms:1234`. Ids only, never tokens. */
  key: string;
  /** The account's daily limit as tado last reported it; unknown counts as standard. */
  dailyLimit: number | undefined;
  load: () => Promise<T>;
  /**
   * Treat an entry older than this as expired, even within its lifetime (e.g. a write that needs
   * the current state for its undo). When the quota is used up the entry is still served stale.
   */
  maxAgeMs?: number;
}

interface Entry {
  value: unknown;
  at: number;
}

/**
 * In-memory cache of tado answers, so most questions cost no tado calls. Holds tado data only,
 * never tokens. Concurrent requests for the same entry share one tado call. When tado's quota is
 * used up, an expired entry is served (marked stale) rather than failing.
 */
export class TadoCache {
  readonly #entries = new Map<string, Entry>();
  /**
   * Loads in progress. `forgotten` is set when a write invalidates the entry mid-load: the answer
   * may predate the write, so it goes to the callers already waiting but is not cached.
   */
  readonly #inFlight = new Map<string, { promise: Promise<unknown>; forgotten: boolean }>();
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(options: { now?: () => number; maxEntries?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 1000;
  }

  async get<T>(request: CacheGet<T>): Promise<Cached<T>> {
    const fullKey = `${request.account}|${request.kind}|${request.key}`;
    const entry = this.#entries.get(fullKey);
    const lifetime = Math.min(
      lifetimeFor(request.kind, request.dailyLimit),
      request.maxAgeMs ?? Number.POSITIVE_INFINITY,
    );
    const now = this.#now();
    if (entry !== undefined && now - entry.at < lifetime) {
      return { value: entry.value as T, asOf: entry.at, fromCache: true, stale: false };
    }

    let flight = this.#inFlight.get(fullKey);
    if (flight === undefined) {
      const started = { promise: request.load() as Promise<unknown>, forgotten: false };
      flight = started;
      this.#inFlight.set(fullKey, started);
      const clear = () => {
        if (this.#inFlight.get(fullKey) === started) this.#inFlight.delete(fullKey);
      };
      started.promise.then(clear, clear);
    }
    try {
      const value = (await flight.promise) as T;
      const at = this.#now();
      if (!flight.forgotten) this.#set(fullKey, { value, at });
      return { value, asOf: at, fromCache: false, stale: false };
    } catch (error) {
      if (entry !== undefined && isTadoError(error, 'rate_limited')) {
        return { value: entry.value as T, asOf: entry.at, fromCache: true, stale: true };
      }
      throw error;
    }
  }

  /**
   * Forget entries for an account, e.g. after a write changes them. A load already in flight is
   * forgotten too, so an answer read before the write can't land in the cache after it.
   */
  invalidate(account: string, kind: CacheKind, key?: string): void {
    const prefix = `${account}|${kind}|`;
    const matches = (fullKey: string) =>
      key === undefined ? fullKey.startsWith(prefix) : fullKey === `${prefix}${key}`;
    for (const fullKey of this.#entries.keys()) {
      if (matches(fullKey)) this.#entries.delete(fullKey);
    }
    for (const [fullKey, flight] of this.#inFlight) {
      if (matches(fullKey)) {
        flight.forgotten = true;
        this.#inFlight.delete(fullKey);
      }
    }
  }

  #set(fullKey: string, entry: Entry): void {
    this.#entries.delete(fullKey);
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done !== true) this.#entries.delete(oldest.value);
    }
    this.#entries.set(fullKey, entry);
  }
}

export function lifetimeFor(kind: CacheKind, dailyLimit: number | undefined): number {
  const [standard, subscription] = LIFETIMES[kind];
  return dailyLimit !== undefined && dailyLimit >= SUBSCRIPTION_QUOTA ? subscription : standard;
}
