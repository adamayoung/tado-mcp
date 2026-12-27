/**
 * A fake tado (login.tado.com, my.tado.com, hops.tado.com, minder.tado.com and
 * energy-insights.tado.com) behind `fetch`, for tests.
 *
 * Writes (any method but GET) are recorded in `state.writes` and answer 204 unless a fixture keyed
 * `"<METHOD> <host> <path>"` says otherwise.
 *
 * Data endpoints answer from `state.fixtures`, keyed `"<host> <path>"`, e.g.
 * `"hops /homes/1234/rooms"`, `"my /api/v2/homes/1234/weather"` or
 * `"minder /v1/homes/1234/runningTimes"` or `"energy /api/homes/1234/tariffs"`. A fixture is the JSON body, or a
 * function of the URL returning a body, or a `Response` to send as is. `/me` and `/homes/{id}`
 * are built in.
 */
export const EMAIL = 'me@example.com';
export const HOME_ID = 1234;

export interface FakeTadoOptions {
  email?: string;
  /** Homes: id -> generation. */
  homes?: Record<number, string>;
}

export function fakeTado(options: FakeTadoOptions = {}) {
  const email = options.email ?? EMAIL;
  const homes = options.homes ?? { [HOME_ID]: 'LINE_X' };
  const state = {
    /** What the device token endpoint answers next. */
    device: 'pending' as 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired',
    deviceStarts: 0,
    devicePolls: 0,
    refreshes: 0,
    /** Refresh tokens tado still accepts. */
    validRefreshTokens: new Set<string>(),
    validAccessTokens: new Set<string>(),
    issued: 0,
    apiCalls: 0,
    remaining: 19_000,
    /** Answer every data call with 429, as when the account's daily quota is used up. */
    quotaUsedUp: false,
    /** Delay (ms) before answering `/me`, to test concurrency. */
    meDelayMs: 0,
    /** Fail /token with 503 instead of answering. */
    loginDown: false,
    /** Delay (ms) before answering a refresh, to test concurrency. */
    refreshDelayMs: 0,
    expiresIn: 599,
    /** What device_authorize says: seconds between polls, and how long the code lasts. */
    interval: 5,
    deviceExpiresIn: 300,
    /** Data answers, by `"<host> <path>"`. */
    fixtures: new Map<string, unknown>(),
    /** Paths requested from my, hops, minder and energy, in order (host and path, no query; writes are
     * prefixed with their method). */
    requests: [] as string[],
    /** Writes sent to my, hops, minder and energy, in order, with their parsed JSON bodies. */
    writes: [] as { method: string; host: string; path: string; body: unknown }[],
  };

  const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...extra },
    });

  const issueTokens = () => {
    state.issued += 1;
    const access = `tado-access-${state.issued}`;
    const refresh = `tado-refresh-${state.issued}`;
    state.validAccessTokens.add(access);
    state.validRefreshTokens.add(refresh);
    return {
      access_token: access,
      refresh_token: refresh,
      expires_in: state.expiresIn,
      token_type: 'bearer',
    };
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    if (url.origin === 'https://login.tado.com') {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      if (form.get('client_id') !== '1bb50063-6b0c-4d11-bd99-387f4a91cc46') {
        return json(400, { error: 'invalid_client' });
      }
      if (url.pathname === '/oauth2/device_authorize' && method === 'POST') {
        state.deviceStarts += 1;
        return json(200, {
          device_code: `device-code-${state.deviceStarts}`,
          user_code: 'ABC123',
          verification_uri: 'https://login.tado.com/oauth2/device',
          verification_uri_complete: 'https://login.tado.com/oauth2/device?user_code=ABC123',
          expires_in: state.deviceExpiresIn,
          interval: state.interval,
        });
      }
      if (url.pathname === '/oauth2/token' && method === 'POST') {
        if (state.loginDown) return json(503, {});
        const grant = form.get('grant_type');
        if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
          state.devicePolls += 1;
          switch (state.device) {
            case 'pending':
              return json(400, { error: 'authorization_pending' });
            case 'slow_down':
              return json(400, { error: 'slow_down' });
            case 'denied':
              return json(400, { error: 'access_denied' });
            case 'expired':
              return json(400, { error: 'expired_token' });
            case 'approved':
              state.device = 'expired'; // a device code is good for one exchange
              return json(200, issueTokens());
          }
        }
        if (grant === 'refresh_token') {
          state.refreshes += 1;
          if (state.refreshDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, state.refreshDelayMs));
          }
          const presented = form.get('refresh_token') ?? '';
          if (!state.validRefreshTokens.delete(presented)) {
            return json(400, {
              error: 'invalid_grant',
              error_description: 'refresh_token_not_found',
            });
          }
          return json(200, issueTokens());
        }
      }
      return json(404, {});
    }

    const hosts: Record<string, string> = {
      'https://my.tado.com': 'my',
      'https://hops.tado.com': 'hops',
      'https://minder.tado.com': 'minder',
      'https://energy-insights.tado.com': 'energy',
      'https://ext.api.tado.com': 'graphql',
    };
    const host = hosts[url.origin];
    if (host !== undefined) {
      state.apiCalls += 1;
      const write = method !== 'GET';
      state.requests.push(write ? `${method} ${host} ${url.pathname}` : `${host} ${url.pathname}`);
      state.remaining -= 1;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const quotaHeaders = {
        'ratelimit-policy': '"perday";q=20000;w=86400',
        ratelimit: `"perday";r=${state.remaining}`,
      };
      if (state.quotaUsedUp) {
        return json(429, {}, { ...quotaHeaders, ratelimit: '"perday";r=0;t=3600' });
      }
      if (!state.validAccessTokens.has(auth.replace(/^Bearer /, ''))) {
        return json(401, { errors: [{ code: 'unauthorized' }] }, quotaHeaders);
      }
      if (write) {
        state.writes.push({
          method,
          host,
          path: url.pathname,
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
        });
        const answer = state.fixtures.get(`${method} ${host} ${url.pathname}`);
        if (answer === undefined) return new Response(null, { status: 204, headers: quotaHeaders });
        const body: unknown =
          typeof answer === 'function' ? (answer as (u: URL) => unknown)(url) : answer;
        return body instanceof Response ? body : json(200, body, quotaHeaders);
      }
      const fixture = state.fixtures.get(`${host} ${url.pathname}`);
      if (fixture !== undefined) {
        const body: unknown =
          typeof fixture === 'function' ? (fixture as (u: URL) => unknown)(url) : fixture;
        return body instanceof Response ? body : json(200, body, quotaHeaders);
      }
      if (host !== 'my') {
        return json(404, { errors: [{ code: 'not.found' }] }, quotaHeaders);
      }
      if (url.pathname === '/api/v2/me') {
        if (state.meDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.meDelayMs));
        }
        return json(
          200,
          {
            id: 'user-uuid',
            name: 'Test User',
            email,
            homes: Object.keys(homes).map((id) => ({ id: Number(id), name: `Home ${id}` })),
          },
          quotaHeaders,
        );
      }
      const home = /^\/api\/v2\/homes\/(\d+)$/.exec(url.pathname);
      if (home?.[1] !== undefined && homes[Number(home[1])] !== undefined) {
        return json(
          200,
          {
            id: Number(home[1]),
            name: `Home ${home[1]}`,
            dateTimeZone: 'Europe/London',
            generation: homes[Number(home[1])],
            address: { addressLine1: '1 Example Street' },
          },
          quotaHeaders,
        );
      }
      return json(404, { errors: [{ code: 'not.found' }] }, quotaHeaders);
    }
    throw new Error(`unexpected fetch ${url.href}`);
  };

  return { fetch, state };
}
