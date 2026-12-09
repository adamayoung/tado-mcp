/** A fake tado (login.tado.com and my.tado.com) behind `fetch`, for tests. */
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
    /** Fail /token with 503 instead of answering. */
    loginDown: false,
    /** Delay (ms) before answering a refresh, to test concurrency. */
    refreshDelayMs: 0,
    expiresIn: 599,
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
          expires_in: 300,
          interval: 5,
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

    if (url.origin === 'https://my.tado.com') {
      state.apiCalls += 1;
      state.remaining -= 1;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const quotaHeaders = {
        'ratelimit-policy': '"perday";q=20000;w=86400',
        ratelimit: `"perday";r=${state.remaining}`,
      };
      if (!state.validAccessTokens.has(auth.replace(/^Bearer /, ''))) {
        return json(401, { errors: [{ code: 'unauthorized' }] }, quotaHeaders);
      }
      if (url.pathname === '/api/v2/me') {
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
