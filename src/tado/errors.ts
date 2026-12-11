/**
 * Why a tado call failed, coarsely:
 * - `auth`: tado refused the token (expired or revoked); the user needs to reconnect.
 * - `forbidden`: the account may not use this (often a feature that needs a tado subscription).
 * - `not_found`: no such home, room or device, or the feature isn't installed.
 * - `rate_limited`: the account's daily API quota is used up, or (with `dailyQuota` false) a
 *   service outside that quota (Energy IQ, the app GraphQL API) is asking us to slow down.
 * - `invalid`: the request is malformed; the message is ours and safe to show.
 * - `rejected`: tado answered another 4xx (e.g. 422 for a change it won't make right now).
 * - `upstream`: tado failed, timed out or answered something unexpected.
 */
export type TadoErrorKind =
  'auth' | 'forbidden' | 'not_found' | 'rate_limited' | 'invalid' | 'rejected' | 'upstream';

export class TadoError extends Error {
  readonly kind: TadoErrorKind;
  /** For `rate_limited`: seconds until tado says the quota refills, when it says. */
  readonly retryAfterSeconds?: number;
  /** For `rejected`: tado's HTTP status. */
  readonly status?: number;
  /** For `rate_limited`: false when the 429 came from a host outside the daily quota. */
  readonly dailyQuota: boolean;

  constructor(
    kind: TadoErrorKind,
    message: string,
    options: { retryAfterSeconds?: number; status?: number; dailyQuota?: boolean } = {},
  ) {
    super(message);
    this.name = 'TadoError';
    this.kind = kind;
    this.dailyQuota = options.dailyQuota ?? true;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.status !== undefined) this.status = options.status;
  }
}

export function isTadoError(error: unknown, kind?: TadoErrorKind): error is TadoError {
  return error instanceof TadoError && (kind === undefined || error.kind === kind);
}
