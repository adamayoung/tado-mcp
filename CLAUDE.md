# CLAUDE.md

MCP server for tado X smart heating, served over the MCP Streamable HTTP transport. TypeScript,
ESM, Node >= 22, official `@modelcontextprotocol/sdk`, Express 5, zod 4, vitest. Modelled on
`adamayoung/smartmeter-mcp`. `README.md` has the user-facing docs; `docs/deploy.md` the Azure setup.

## Commands

```sh
npm ci
npm run check        # typecheck + lint + format:check + tests. THE gate: run before every commit/PR
npm test             # vitest only; `npx vitest run test/oauth` for one area
npm run format       # prettier --write (format:check fails otherwise)
npm run dev          # tsx watch src/index.ts, listens on 0.0.0.0:3000
npm run build        # tsc -> dist/ (src only)
```

CI (`.github/workflows/ci.yml`, workflow name `CI`) runs the same steps plus `npm run build` on
Node 22 and 24, and builds and starts the Docker image. `deploy.yml` (owned separately, with
`infra/`) pushes `ghcr.io/adamayoung/tado-mcp` and deploys after CI passes on main.

## Non-negotiable rules

1. **Reads GET, writes are explicit.** Read tools register with `READ_ONLY` (`src/tools/result.ts`)
   and only call `context.tado.get`. Write tools (approved by Adam 2026-12-09) register with
   `WRITE` (easy to undo) or `WRITE_DESTRUCTIVE` (replaces a schedule, turns everything off), call
   `context.tado.send`, pass `{ write: true }` to `runTool`, return the previous state so the
   change can be undone, default to ending at the next schedule change, and `forget()` the cache
   entries they change instead of refetching. Never retry a write.
2. **No credentials stored or logged.** There is no Basic auth: tado tokens rotate, so the only way
   in is a bearer token from our OAuth server (`src/oauth/`). A new `McpServer`, transport and
   `TadoApi` per HTTP request.
   - OAuth is stateless: client ids, sign-in requests, device sign-ins, codes and tokens are
     AES-256-GCM envelopes (`TokenSealer`, AAD `tado-mcp/<kind>/v1`) sealed with
     `OAUTH_TOKEN_KEY` (Key Vault in prod). Access tokens carry tado's access token, email and
     homes; refresh tokens carry tado's refresh token. No token store or database.
   - **Rotation mirror:** tado revokes a refresh token when it's used. `exchangeRefreshToken` does
     exactly one tado refresh and returns the new pair. `#refreshes` (5 minutes, by hash of the
     presented token) gives a repeated or racing refresh the same answer. Never refresh tado
     anywhere else (not in tool calls): the client would be left holding a dead token.
   - Server memory is limited to: used code ids (`UsedTokens`), `#refreshes`, the failed-auth
     limiter (per IP), the tool call limiter and `QuotaTracker` (per account hash), and the
     device-poll throttle. Caches of tado data (phase 2) hold no tokens.
   - The session reaches tools as `context.session` (`TadoSession`, redacted in JSON, inspect and
     string interpolation) and tado only through `context.tado`.
   - Never log headers, bodies, query strings, emails, tokens, device codes, temperatures or
     presence. Never put tokens in a tool result. `no-console` is a lint error. Tests assert logs
     hold none of them; add the same assertion for new tools.
3. **Tokens only go to tado over HTTPS.** `src/tado/urls.ts` bases, `redirect: 'error'`, every
   URL checked to stay under its base, ids validated with `id()` before they go into a path.
4. **Budget tado calls.** Standard accounts get 100 calls a day, shared with every app on the
   account. Every response's `ratelimit` headers go to `QuotaTracker`; after a 429 or `r=0`,
   `TadoApi` refuses to call until the refill time. Prefer bulk endpoints (hops `rooms` returns all
   rooms in one call), cache with lifetimes scaled to the quota, never fan out over rooms.
5. **Tools never say tado in their names.** Generic, task-shaped names (`get_room_state`).
6. **Allow-list.** `ALLOWED_USERS` holds tado account emails (lower-cased). Checked at sign-in,
   at refresh and on every bearer use. The sign-in page shows the same message for "not allowed"
   and "declined in tado". Sign-in also needs `SIGNIN_PASSPHRASE`, checked before any tado call.

## tado API

- Sign-in: `login.tado.com/oauth2/device_authorize` then `/token` (device-code grant, public
  client id in `urls.ts`, scope `offline_access`). Access tokens last ~10 minutes.
- tado X uses two hosts: `hops.tado.com/homes/{id}/...` (rooms, roomsAndDevices, schedules,
  manualControl, quickActions, airComfort, programmer/domesticHotWater) and
  `my.tado.com/api/v2/` (`/me`, `/homes/{id}` with `generation: LINE_X`, state, presenceLock,
  weather, mobileDevices, `zones/{room}/dayReport`), plus `minder.tado.com/v1/homes/{id}/runningTimes`
  for heating time. Community reference:
  `github.com/HeeroML/ha-tado-x` `docs/API.md`.

## Layout

```
src/index.ts          entry: loadConfig, logger, listen, graceful shutdown
src/config.ts         env vars, validated with zod (PUBLIC_URL, OAUTH_TOKEN_KEY, SIGNIN_PASSPHRASE required)
src/http/app.ts       Express: /healthz, POST /mcp, request log, wiring
src/auth/             middleware.ts (bearer only), rateLimiter.ts, callLimiter.ts, allowList.ts
src/oauth/            sealer.ts, provider.ts (TadoOAuthProvider), router.ts (SDK router + passphrase
                      and device-code sign-in), loginPage.ts, replay.ts
src/tado/             auth.ts (device code, refresh), api.ts (TadoApi), quota.ts, cache.ts
                      (TadoCache, lifetimes per CacheKind), session.ts, errors.ts, urls.ts
src/mcp/              context.ts (ToolContext), server.ts (instructions; rate limits + audit wrapper)
src/tools/            index.ts, homes.ts (list_homes), usage.ts (get_api_usage), history.ts
                      (get_room_history, get_heating_time), weather.ts (get_weather,
                      get_air_comfort), presence.ts (get_presence), hotWater.ts
                      (get_hot_water_state), hotWaterSchedule.ts (get_hot_water_schedule),
                      presenceControl.ts (set_presence, set_hot_water), scheduleControl.ts
                      (set_schedule), dates.ts, result.ts,
                      shared.ts (homeIdInput, roomIdInput, resolveHome, cached, freshness)
test/                 mirrors src; test/fakeTado.ts fakes login, my and hops over fetch
                      (data from state.fixtures; writes
                      land in state.writes and answer 204 unless a `"<METHOD> host path"` fixture says otherwise); test/tools/harness.ts connects an MCP client
```

## How tools are built

- Register in `register(server, context)` with a snake_case name, `title`, `description`, a raw
  zod `inputSchema` (`.describe()` every field, bound sizes) and annotations. List the module in
  `src/tools/index.ts`.
- Wrap the body in `runTool(context, name, async () => ...)` and return `jsonResult(data, details)`;
  `details` are audit facts (counts, tado calls spent). Never ids, temperatures, presence or
  emails in audit details.
- Errors the model can act on are tool results. `TadoApi` throws `TadoError`; `runTool` maps it.
  Another 4xx from tado is `rejected` (with `status`); catch it where a tool knows why (e.g. 422).
- Fetch tado data through `cached(context, kind, key, load)` and spread `freshness(result)` into
  the answer (`asOf`, and `stale` when the quota ran out). Resolve the home with
  `resolveHome(context, homeId)`. Pick the `CacheKind` that matches the data; add one to
  `LIFETIMES` in `src/tado/cache.ts` if none fits.
- Tests use `connect()` from `test/tools/harness.ts` with fixtures shaped like tado's real
  answers (see the community API notes), and assert `expectNoSecrets(lines)`, the tado calls spent
  (`tado.state.apiCalls`), a second call served from cache, and the error paths.

## Style

- Prettier (single quotes, 100 cols) and typescript-eslint `recommendedTypeChecked`. Use
  `import type` for type-only imports and `.js` extensions on relative imports (NodeNext).
- `strict` + `noUncheckedIndexedAccess`: handle `undefined` from indexing instead of using `!`.
- Private class state uses `#fields`. Short doc comments explain why, not what.
- TypeScript is pinned to `~6.0` because typescript-eslint doesn't support 7 yet. Don't bump it.
- Public repo: no personal data. Use placeholders such as `mcp.example.com` and
  `user@example.com`.
