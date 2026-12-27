/** What the suite and the fake tado say to each other on the control port. */

/** POST /reset: forget everything and become this account. */
export interface FakeReset {
  email?: string;
  /** Homes: id -> generation. */
  homes?: Record<number, string>;
  /** Seconds between device polls. Defaults to 1 so tests needn't wait for tado's usual 5. */
  interval?: number;
}

/** A canned answer. With no status it's a 200 with tado's usual quota headers. */
export interface FakeAnswer {
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
}

/** POST /set: change what the fake answers next. See `state` in test/fakeTado.ts. */
export interface FakeSet {
  device?: 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired';
  deviceExpiresIn?: number;
  expiresIn?: number;
  loginDown?: boolean;
  meDelayMs?: number;
  quotaUsedUp?: boolean;
  refreshDelayMs?: number;
  remaining?: number;
  /** Added to the tokens tado accepts. */
  validAccessTokens?: string[];
  validRefreshTokens?: string[];
  /** Answers by `"<host> <path>"`, or `"<METHOD> <host> <path>"` for a write. */
  fixtures?: Record<string, FakeAnswer>;
}

/** What the server under test has asked for since the last reset (deviceStarts: ever). */
export interface FakeState {
  deviceStarts: number;
  devicePolls: number;
  refreshes: number;
  apiCalls: number;
  requests: string[];
  writes: { method: string; host: string; path: string; body?: unknown }[];
}
