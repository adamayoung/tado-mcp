# tado-mcp in Swift

The same server as `src/`, being ported to Swift. **It isn't deployed**: the live server is still
the TypeScript one, and merging changes here doesn't redeploy it. "The same" is decided by the
[parity suite](../parity/README.md), which runs against both images.

| Part                                                                    | State                    |
| ----------------------------------------------------------------------- | ------------------------ |
| Settings, JSON logs, `/healthz`, `/mcp` for 2025 clients and 2026-07-28 | Ported                   |
| Bearer check, allow-list, rate limits, audit lines                      | Ported                   |
| tado client with quota and cache                                        | Ported                   |
| `list_homes`, `get_api_usage`                                           | Ported                   |
| Sign-in: OAuth metadata, `/register`, `/authorize`, `/token`, the pages | Ported                   |
| The other 36 tools                                                      | Not started, not decided |

With the same `OAUTH_TOKEN_KEY` and `PUBLIC_URL`, either server opens the other's tokens, so clients
stay signed in when one replaces the other. **Never run both at once with the same key**: each would
spend the same tado refresh token, and tado ends a sign-in whose token is used twice.

## Commands

Needs Swift 6.4.4 or newer, on Linux or macOS 15.

```sh
swift build
swift test
# Data races in the shared state:
TSAN_OPTIONS=suppressions=$PWD/tsan-suppressions.txt swift test --sanitize=thread --scratch-path .build/tsan
swift format --in-place --recursive Package.swift Sources Tests
swift format lint --strict --recursive Package.swift Sources Tests
swift run TadoMCP          # reads the same environment variables as the TypeScript server
```

From the repository root, the image and the parity suite:

```sh
docker build -t tado-mcp:swift swift/
docker build -t tado-mcp:local .
PARITY_IMAGE=tado-mcp:swift PARITY_PEER_IMAGE=tado-mcp:local PARITY_SCOPE=signin \
  npx vitest run -c parity/vitest.config.ts
```

## Layout

| Target          | What it holds                                                                 |
| --------------- | ----------------------------------------------------------------------------- |
| `TadoKit`       | tado's API: client, quota, cache, session. Knows nothing about MCP or servers |
| `TadoOAuth`     | The OAuth server, its sealed tokens and its pages, apart from the HTTP routes |
| `TadoTools`     | The tools, their schemas, and the registry that runs, limits and audits them  |
| `TadoMCPServer` | Settings, logs, HTTP. A library, so tests run the whole app in process        |
| `TadoMCP`       | `main.swift`: starts the server and exits with its code                       |

The rules in [`CLAUDE.md`](../CLAUDE.md) hold here too: writes are never retried, nothing secret or
personal is logged, and tado is only called through `ToolContext`.

## Worth knowing

- One MCP `Server` serves the whole process, unlike the TypeScript one, which makes a server per
  request. It holds no caller: each call takes its caller from its own HTTP request's bearer token.
- The MCP SDK doesn't check arguments against a tool's schema. `InputSchema` describes the
  arguments once, for both the published schema and the check.
- `Secret` wraps tokens so that printing, describing or reflecting on one shows nothing.
- `Redacted` does the same for types that hold several, such as token payloads.
- Work that tado allows only once (a refresh, collecting an approved sign-in) goes through
  `SharedWork`: a lock, not an actor, so that finding a refresh in flight and starting one can't be
  split by an `await`.
- State that requests race over sits behind NIO's lock where the thread sanitizer has to check it: on
  Linux it can't see inside `Mutex`, and reports correct uses of it as races.
- Security checks don't ask Foundation to parse a caller's URL, because it reads some differently from
  browsers (`RedirectRules`), and don't compare or escape text by `Character`, because a quote with an
  accent on it isn't `"` to Swift but is to a browser (`SignInPage.escape`).
- `JSON` keeps object keys in order, so tool results and `tools/list` match the TypeScript bytes.
- A Swift trap (force unwrap, overflow, index out of range) stops the whole process, so linting
  refuses force unwraps. The image prints a backtrace if one happens anyway.

## Where sign-in differs from the TypeScript server

- Loopback redirect URIs must be spelt plainly: `http://LOCALHOST/` and `http://127.1/` are refused.
- A parameter sent twice is refused by name, and a wrong passphrase is counted in the same step as
  it's checked, so guesses sent together can't outrun the limit.
- Rate-limited answers carry `Retry-After`, but not the draft `RateLimit-*` headers.
- Registration that isn't JSON gets an OAuth error instead of a JSON-RPC one.

## MCP conformance

Checked by hand on 2026-12-27 with `@modelcontextprotocol/conformance` 0.2.0, over a small proxy
that adds a bearer token: the server scenarios for lifecycle, `ping`, `tools/list`, concurrent
streams, DNS rebinding, stateless requests, caching hints and header validation, at 2025-11-25 and
2026-07-28. The only failing checks need the suite's own test tools, prompts or resources, which
this server doesn't have; the TypeScript server fails the same ones.
