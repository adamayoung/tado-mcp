# Architecture

How a request flows, how sign-in and tokens work, and why. `CLAUDE.md` has the rules; this file
has the reasoning behind them.

## Request flow

```
MCP client ──POST /mcp, Bearer <our access token>──▶ Express (src/http/app.ts)
  │  request log (metadata only), Host check (ALLOWED_HOSTS)
  ▼
bearer middleware (src/auth/middleware.ts)
  │  unseal token (TokenSealer) → TadoSession { email, tado access token, homes }
  │  ALLOWED_USERS check on every request
  ▼
per request: new McpServer (src/mcp/server.ts) + TadoApi, served by protocol version
  │  wrapToolCalls: ToolCallLimiter (per account hash), one audit line per tool call
  ▼
tool handler (src/tools/*) → runTool → cached(...) → TadoCache → context.tado (TadoApi)
                                                                   │ QuotaTracker reads ratelimit
                                                                   ▼
                                                     my / hops / minder / energy-insights / ext.api .tado.com (HTTPS only)
```

The server is stateless per request: no MCP sessions, JSON responses. The only state shared
between requests is in memory (see below), which is why the app runs as a single instance.

### Protocol versions

`POST /mcp` serves two generations of MCP from the same tools:

- **2025 versions** (`initialize` handshake): the SDK's `NodeStreamableHTTPServerTransport`, stateless
  and answering JSON. The SDK's own fallback for these clients would answer with event streams, so
  `isLegacyRequest` routes them to the transport instead.
- **2026-07-28** (no handshake, every request carries its version and client in `_meta`):
  `createMcpHandler`. It also answers JSON, because no tool sends notifications while it runs. Its
  error messages can quote headers and arguments, so only the error's name and code are logged.

The server declares `tools.listChanged: false`: tools only change with a deploy. A client that calls
`subscriptions/listen` is told so and its stream ends at once, so none outlives its access token.

### What lives in memory

| What                      | Where                                | Keyed by                    |
| ------------------------- | ------------------------------------ | --------------------------- |
| Used authorization codes  | `UsedTokens` (`src/oauth/replay.ts`) | code id                     |
| Recent refreshes (5 min)  | `#refreshes` in the provider         | hash of the presented token |
| Failed passphrase limiter | `src/auth/rateLimiter.ts`            | client IP                   |
| Tool call limiter         | `src/auth/callLimiter.ts`            | account hash                |
| tado quota                | `QuotaTracker`                       | account hash                |
| tado data                 | `TadoCache`                          | account hash, kind, ids     |
| Device-poll throttle      | sign-in router                       | hash of the device code     |
| Sign-in results (5 min)   | `checks` in the sign-in router       | hash of the device code     |

Only recent refreshes and sign-in results hold tokens (and the latter the email), for up to 5
minutes, so that a lost answer can be given again. Nothing else holds tokens, emails or passwords.
The account hash (`accountKey`) is a hash of the tado email. Losing it all on a restart costs some
tado calls, and a sign-in or refresh whose answer was lost just before it.

## Sign-in

tado only offers the OAuth **device-code** flow to third parties. Our server is itself an OAuth
2.1 authorization server (`mcpAuthRouter` plus `TadoOAuthProvider`), so MCP clients
do a normal authorization-code + PKCE flow with us, and our `/authorize` page runs tado's device
flow behind it:

1. The client registers (dynamic client registration; the client id is its own sealed metadata)
   and opens `/authorize`. Redirect URIs must be Claude's callback, a loopback URI, or one listed
   in `OAUTH_REDIRECT_URIS`.
2. **Passphrase.** The page asks for `SIGNIN_PASSPHRASE` (compared as SHA-256 digests in constant
   time; failures are rate-limited per IP). Nothing reaches tado before this passes.
3. **Device code.** We call tado's `device_authorize` and show the user code and tado's link. The
   user approves in tado. The page polls `/login/poll` (throttled to tado's interval) and also
   polls straight away when it becomes visible again.
4. On approval we read `/me` and each home (`generation: LINE_X` only), check `ALLOWED_USERS`, and
   redirect to the client with a sealed authorization code. "Not allowed" and "declined in tado"
   show the same message, so the page doesn't reveal who is allowed. tado answers an approved
   device code only once, so the result is kept for 5 minutes: if the connection drops, the next
   check gets a fresh code for the same sign-in. Those codes share one id, so only one works.
5. The client exchanges the code (single use, via `UsedTokens`) for our access and refresh tokens.

### Where the router comes from

SDK v2 dropped its authorization server in favour of dedicated identity providers. tado only offers
a device-code flow, so one of those can't stand in for ours. `mcpAuthRouter` and the OAuth error
classes therefore come from `@modelcontextprotocol/server-legacy/auth`, the SDK's frozen copy of
the v1 code. That package goes away in SDK v3: `/authorize`, `/token`, `/register` and the metadata
need handlers of our own before then.

### Why a passphrase

Without it, anyone who finds the URL could start a tado device sign-in from our page: the server
would be a ready-made device-code phishing page ("approve this code in tado") that hands the
attacker a token for whoever approves, and every attempt spends calls on our side. The allow-list
alone can't stop that, because it can only be checked after tado says who approved. The
passphrase gates the page before tado is involved, so only people who know it can start a
sign-in at all.

### Phone apps that use a single-window auth view

Some phone apps (for example AI chat apps that sign in to MCP connectors inside an in-app web
view) open OAuth in one window. Tapping tado's link replaces our waiting page, so nothing finishes
the redirect. The approve page therefore:

- says to approve in another browser or device (tado's short link plus the code),
- shows a **Copy tado link** button (when the clipboard API is available),
- polls as soon as the page is visible again (`visibilitychange`, `focus`, `pageshow`).

So on a phone: tap **Copy tado link**, paste it into Safari (or another browser), approve in tado,
switch back to the app, and the page completes by itself. There is also an "I've approved it"
button that posts to `/login/complete`.

## Tokens

All OAuth artefacts are **AES-256-GCM envelopes** (`TokenSealer`, `src/oauth/sealer.ts`) sealed
with `OAUTH_TOKEN_KEY`, each with its own AAD `tado-mcp/<kind>/v1`, so one kind can't be replayed
as another. There is no token store or database.

| Artefact        | Carries                            | Lifetime                                 |
| --------------- | ---------------------------------- | ---------------------------------------- |
| Client id       | registered client metadata         | long-lived                               |
| Sign-in request | the pending `/authorize` request   | short                                    |
| Device sign-in  | tado's device code                 | as long as tado's device code            |
| Auth code       | tado tokens, email, homes          | short, single use                        |
| Access token    | tado's access token, email, homes  | ends 60 s before tado's (~10 min)        |
| Refresh token   | tado's refresh token, email, homes | `OAUTH_REFRESH_TOKEN_TTL_SECONDS` (30 d) |

Rotating `OAUTH_TOKEN_KEY` invalidates every token at once: every client signs in again.

### The rotation mirror

tado revokes a refresh token as soon as it's used. If the server refreshed tado on its own (say
inside a tool call when tado's access token ran out), the client would be left holding a refresh
token that wraps a revoked tado token, and its next refresh would fail.

So the server mirrors tado's rotation one for one:

- Our access token expires just before tado's, so clients refresh first.
- `exchangeRefreshToken` unseals tado's refresh token, does **exactly one** tado refresh, re-checks
  `ALLOWED_USERS`, and returns a new pair sealing tado's new tokens.
- `#refreshes` remembers the answer for 5 minutes by hash of the presented token. A client that
  retries, or races itself, gets the same new pair instead of spending tado's token twice (which
  would revoke the whole chain).
- Nothing else ever refreshes tado. A tool that gets 401 from tado returns an `auth` error telling
  the user to reconnect.

## Quota and caching

Standard accounts get 100 tado calls a day, shared with every app on the account, so budget is
the main design constraint:

- `TadoApi` passes every my, hops and minder response's `ratelimit` headers to `QuotaTracker`.
  After a 429 or `r=0` it refuses to call those hosts until the refill time (`rate_limited`
  error), without touching tado. Energy IQ and the app GraphQL API are kept out of it: whether
  they share the quota is unverified.
- `TadoCache` holds tado answers per account with lifetimes per `CacheKind` (`LIFETIMES`): one for
  the standard quota and a shorter one for a subscription. Concurrent requests for the same entry
  share one call. When the quota is used up, an expired entry is served with `stale: true`.
  `invalidate()` also drops loads in flight, so a read that started before a write can't put the
  old answer back in the cache after it.
- Tools prefer bulk endpoints (`hops rooms` covers every room) and never fan out over rooms.
- Writes read the "before" state first (room, presence and hot water writes always ask tado; the
  rest accept a cache entry up to 5 minutes old), send one call, and `forget()`
  the entries they changed rather than refetching.
- `get_api_usage` reports what `QuotaTracker` last saw, at no cost.

## Logging and audit

JSON lines to stdout (`src/util/logger.ts`), which App Service ships to Log Analytics. Request
lines carry method, path, status and timing; tool calls write one `audit` line (tool, outcome,
error class, ms, client, and the tool's `details` such as `tadoCalls`). Sign-in events are audited
too. Never logged: headers, bodies, query strings, emails, tokens, device codes, temperatures,
presence. Tests assert this with `expectNoSecrets`.

## Deployment shape

One Linux container on Azure App Service (the plan shared by all the MCP servers, owned by
`adamayoung/mcp-platform`), image
`ghcr.io/<owner>/tado-mcp`, pinned to one instance. Secrets (`OAUTH_TOKEN_KEY`,
`SIGNIN_PASSPHRASE`) are Key Vault references resolved by the app's managed identity. GitHub
deploys with OIDC and only has Website Contributor on the web app. Details:
[deploy.md](deploy.md).
