# CLAUDE.md

MCP server for tado X smart heating, served over the MCP Streamable HTTP transport. TypeScript,
ESM, Node >= 22, official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`,
`node`, `express`; `server-legacy` for the OAuth router; `client` in tests), Express 5, zod 4, vitest. Modelled on
`adamayoung/smartmeter-mcp` and `adamayoung/icloud-mcp` (same auth, deploy and tool patterns).
18 read tools and 20 write tools, all shipped; `docs/tado-api.md` says which are verified
live.

## Docs and skills

| File                               | Read it when                                                      |
| ---------------------------------- | ----------------------------------------------------------------- |
| `README.md`                        | User-facing: tools, endpoints, connecting, configuration          |
| `docs/architecture.md`             | Request flow, sign-in, tokens, rotation mirror, quota and caching |
| `docs/tado-api.md`                 | tado hosts, endpoints per tool, what's verified live, quirks      |
| `docs/tools.md`                    | Tool catalogue: tado calls, cache kinds, undo for each write      |
| `docs/deploy.md`                   | Azure resources, deploys, secrets, custom domain, logs            |
| `parity/README.md`                 | Black-box tests that any server image (this or Swift) must pass   |
| `swift/README.md`                  | The Swift port: layout, commands, what's ported, what isn't       |
| `.claude/skills/add-mcp-tool`      | Adding or changing a tool (cache, quota, tests, docs)             |
| `.claude/skills/live-test-tools`   | Testing tools against a real home after a deploy                  |
| `.claude/skills/deploy-and-verify` | Following a merge through CI and Deploy to `/healthz`             |
| `.claude/skills/azure-ops`         | setup.sh, passphrase, token key, redirect URIs, allow-list, logs  |

## Commands

```sh
npm ci
npm run check        # typecheck + lint + format:check + tests. THE gate: run before every commit/PR
npm test             # vitest only; `npx vitest run test/oauth` for one area
npm run format       # prettier --write (format:check fails otherwise)
npm run dev          # tsx watch src/index.ts, listens on 0.0.0.0:3000
npm run build        # tsc -> dist/ (src only)
npx tsx parity/golden/generate.ts   # after changing a tool: refresh the golden tools/list
```

CI (`.github/workflows/ci.yml`, workflow name `CI`) runs the same steps plus `npm run build` on
Node 22 and 24, and builds and starts the Docker image. `deploy.yml` (owned separately, with
`infra/`) pushes `ghcr.io/adamayoung/tado-mcp` and deploys after CI passes on main.

## Non-negotiable rules

1. **Reads GET, writes are explicit.** Read tools register with `READ_ONLY` (`src/tools/result.ts`)
   and only call `context.tado.get`. Write tools (approved by Adam 2026-12-09) register with
   `WRITE` (easy to undo), `WRITE_ADD` (adds an entry, not idempotent) or `WRITE_DESTRUCTIVE`
   (replaces a schedule, turns everything off, deletes an entry), call `context.tado.send`, pass
   `{ write: true }` to `runTool`, return the previous state so the change can be undone, default
   to ending at the next schedule change where there is one, and `forget()` the cache entries they
   change instead of refetching (including state the write changes indirectly, such as room
   targets after holiday or away changes). Never retry a write. The one exception is
   `identify_device`, which falls back once to GraphQL when hops answers 404/405: identifying
   blinks a light, so a second request is harmless.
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
     limiter (per IP), the tool call limiter and `QuotaTracker` (per account hash), the device-poll
     throttle, and finished sign-ins (`checks`, 5 minutes, by hash of the device code) so a lost
     answer can be given again. The tado data cache (`TadoCache`) holds no tokens.
   - The session reaches tools as `context.session` (`TadoSession`, redacted in JSON, inspect and
     string interpolation) and tado only through `context.tado`.
   - Never log headers, bodies, query strings, emails, tokens, device codes, temperatures or
     presence. Never put tokens in a tool result. `no-console` is a lint error. Tests assert logs
     hold none of them; add the same assertion for new tools.
3. **Tokens only go to tado over HTTPS.** `src/tado/urls.ts` bases, `redirect: 'error'`, every
   URL checked to stay under its base, ids validated with `id()` before they go into a path.
4. **Budget tado calls.** Standard accounts get 100 calls a day, shared with every app on the
   account. Every response's `ratelimit` headers go to `QuotaTracker`; after a 429 or `r=0`,
   `TadoApi` refuses to call until the refill time. Energy IQ and GraphQL are kept out of the
   quota (their limits are unknown); their 429s are reported as "fewer calls to this service",
   not as the daily quota. Prefer bulk endpoints (hops `rooms` returns all
   rooms in one call), cache with lifetimes scaled to the quota, never fan out over rooms.
5. **Tools never say tado in their names.** Generic, task-shaped names (`get_room_state`).
6. **Allow-list.** `ALLOWED_USERS` holds tado account emails (lower-cased). Checked at sign-in,
   at refresh and on every bearer use. The sign-in page shows the same message for "not allowed"
   and "declined in tado". Sign-in also needs `SIGNIN_PASSPHRASE`, checked before any tado call.

## tado API

Full notes, endpoint by endpoint, in `docs/tado-api.md`. In short:

- Sign-in: `login.tado.com/oauth2/device_authorize` then `/token` (device-code grant, public
  client id in `urls.ts`, scope `offline_access`). Access tokens last ~10 minutes; refresh tokens
  rotate (each use revokes the old one).
- tado X uses `hops.tado.com/homes/{id}/...` (rooms, roomsAndDevices, schedules, manualControl,
  quickActions, airComfort, programmer/domesticHotWater) and `my.tado.com/api/v2/` (`/me`,
  `/homes/{id}` with `generation: LINE_X`, state, presenceLock, weather, mobileDevices,
  `zones/{room}/dayReport`), plus `minder.tado.com/v1/homes/{id}/runningTimes` for heating time,
  and `energy-insights.tado.com/api/homes/{id}/` (`tariffs`, `meterReadings`) for Energy IQ
  (community-sourced; string ids go into paths through `opaqueId()`),
  and `ext.api.tado.com/apps/graphql` only for `identify_device`'s fallback.
  hops room ids, my `zones/{id}` and minder `zones[].id` are the same numbers.
- Community references: `github.com/HeeroML/ha-tado-x` `docs/API.md`,
  `github.com/banter240/tado_hijack` `docs/tadox_api_collection.json`.
- Quirks found live (details in `docs/tado-api.md`): a day report starts ~23:45 the previous day
  (trim to the local day); schedules end at `24:00`; hot water `boost OFF` leaves a manual OFF, so
  `stop_boost` posts `resumeSchedule`; tado X has no hot water history or relay signal; there is
  no per-room boost.

## Layout

```
src/index.ts          entry: loadConfig, logger, listen, graceful shutdown
src/config.ts         env vars, validated with zod (PUBLIC_URL, OAUTH_TOKEN_KEY, SIGNIN_PASSPHRASE required)
src/version.ts        SERVER_NAME, SERVER_VERSION (/healthz adds GIT_SHA as revision)
src/http/app.ts       Express: /healthz, POST /mcp (2025 and 2026-07-28 protocols), request log, wiring
src/audit/audit.ts    one audit line per tool call and sign-in event; annotate() carries details
src/util/logger.ts    JSON-lines logger (stdout -> AppServiceConsoleLogs)
src/auth/             middleware.ts (bearer only), rateLimiter.ts, callLimiter.ts, allowList.ts
src/oauth/            sealer.ts, provider.ts (TadoOAuthProvider), router.ts (SDK router + passphrase
                      and device-code sign-in), loginPage.ts, replay.ts
src/tado/             auth.ts (device code, refresh), api.ts (TadoApi), quota.ts, cache.ts
                      (TadoCache, lifetimes per CacheKind), session.ts, errors.ts, urls.ts
src/mcp/              context.ts (ToolContext), server.ts (instructions; rate limits + audit wrapper)
src/tools/            index.ts (defaultToolModules), types.ts (ToolModule), result.ts (READ_ONLY,
                      WRITE, WRITE_ADD, WRITE_DESTRUCTIVE, jsonResult, runTool), shared.ts
                      (homeIdInput, roomIdInput, resolveHome, cached, freshness, forget), dates.ts
  reads               homes.ts (list_homes), rooms.ts (list_rooms, get_room_state, get_schedule),
                      history.ts (get_room_history, get_heating_time), weather.ts (get_weather,
                      get_air_comfort), presence.ts (get_presence), hotWater.ts
                      (get_hot_water_state), hotWaterSchedule.ts (get_hot_water_schedule),
                      usage.ts (get_api_usage)
  reads + writes      away.ts (get_away_temperature, set_away_temperature), holiday.ts
                      (get_holiday_mode, set_holiday_mode; reads back after writing), energy.ts
                      (get_energy_tariffs, add_energy_tariff, delete_energy_tariff,
                      get_meter_readings, add_meter_reading, delete_meter_reading),
                      homeSettings.ts (get_home_features, get_flow_temperature,
                      set_flow_temperature; 404 = no OpenTherm, cached as available: false)
  writes              heatingControl.ts (set_room_temperature, resume_schedule, set_open_window,
                      boost_heating, turn_off_heating), scheduleControl.ts (set_schedule),
                      hotWaterScheduleControl.ts (set_hot_water_schedule),
                      presenceControl.ts (set_presence, set_hot_water), deviceControl.ts
                      (set_temperature_offset, set_child_lock, set_manual_control_default,
                      identify_device)
test/                 mirrors src; test/fakeTado.ts fakes login, my, hops, minder, energy and graphql over fetch
                      (data from state.fixtures keyed `"<host> <path>"`; writes land in
                      state.writes and answer 204 unless a `"<METHOD> <host> <path>"` fixture
                      says otherwise); test/tools/harness.ts connects an MCP client
                      (connect, audits, expectNoSecrets); test/tools/fixtures.ts shared bodies
parity/               black-box suite run against a server container, with golden tools/list and
                      tokens (own tsconfig and vitest configs; CI: parity.yml, on pull requests)
swift/                the same server in Swift, in progress and not deployed (CI: swift.yml)
infra/                main.bicep, setup.sh (create/update everything), custom-domain.sh
.github/workflows/    ci.yml (CI), deploy.yml (Deploy, after CI on main), infra.yml (Bicep lint)
```

## How tools are built

Step by step in `.claude/skills/add-mcp-tool`. The essentials:

- Register in `register(server, context)` with a snake_case name (reads start `get_`/`list_`;
  a test checks that against `readOnlyHint`), `title`, `description`, a
  `z.object()` `inputSchema` (`.describe()` every field, bound sizes) and annotations. List the module in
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
  (`tado.state.apiCalls`), a second call served from cache, and the error paths. Writes also
  assert `tado.state.writes`, `previous`/`undo`, and that the cache was forgotten.
- Update the README tool table, `docs/tools.md`, and `docs/tado-api.md` for a new endpoint.

## Shipping

- Branch, `npm run check`, PR. CI must be green on Node 22 and 24 before merging.
- Merging to `main` deploys (CI, then Deploy waits for `/healthz` to report the new revision):
  `.claude/skills/deploy-and-verify`. Infra changes need `infra/setup.sh` run by an Owner:
  `.claude/skills/azure-ops`. A merge that only touches `swift/`, `parity/`, `test/`, docs, `*.md`,
  `.claude/` or workflow files skips CI on `main`, so it doesn't deploy (`paths-ignore` in `ci.yml`).
- The app runs on an App Service plan shared with the other MCP servers. The plan
  has its own resource group and belongs to the `adamayoung/mcp-platform` repo: change its size
  or settings there, never here. Everything else this app uses is in its own resource group.
- Deploy only swaps the container image. The plan is set by `PLAN_ID` when an Owner runs
  `infra/setup.sh`. Moving to a plan made in another resource group means recreating the web app:
  read the `mcp-platform` README first.
- After a deploy that adds or changes tools, live-test them against a real home with minimal,
  reversible writes (`.claude/skills/live-test-tools`). MCP clients must refresh the connector to
  see new tools. Record what was verified in `docs/tado-api.md`.

## Style

- Prettier (single quotes, 100 cols) and typescript-eslint `recommendedTypeChecked`. Use
  `import type` for type-only imports and `.js` extensions on relative imports (NodeNext).
- `strict` + `noUncheckedIndexedAccess`: handle `undefined` from indexing instead of using `!`.
- Private class state uses `#fields`. Short doc comments explain why, not what.
- TypeScript is pinned to `~6.0` because typescript-eslint doesn't support 7 yet. Don't bump it.
- Public repo: no personal data. No real domain, email, Azure resource names, home or room ids,
  room or person names, or readings. Use placeholders such as `mcp.example.com` and
  `user@example.com`.
