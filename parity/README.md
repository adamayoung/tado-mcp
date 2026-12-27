# Parity kit

Tests that say what "the same server" means, without looking inside it. They run against any
container image over HTTP, with a fake tado behind it, so the TypeScript server and the Swift port
can be held to the same behaviour. They also protect the TypeScript server from its own changes.

## Running it

Needs Docker, `openssl` and `npm ci`. It takes about half a minute.

```sh
docker build -t tado-mcp:local .
PARITY_IMAGE=tado-mcp:local npx vitest run -c parity/vitest.config.ts
```

| Variable            | Meaning                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `PARITY_IMAGE`      | The image to test (required)                                               |
| `PARITY_SCOPE`      | `skeleton`, `signin` or `tools` (default). Each includes the ones before   |
| `PARITY_PEER_IMAGE` | A second image for the "Switching servers" tests. Defaults to the same one |

- `skeleton`: `/healthz`, logs, the bearer check, both MCP protocol generations, call limits. The
  server may have only some tools, but each must match its golden entry.
- `signin`: OAuth metadata, registration, sign-in pages, tokens, refreshes, secrets in logs.
- `tools`: the whole tool list, and how tools treat tado (cache, quota, errors, one write).

To test the Swift server as it grows, and later the cutover and the rollback:

```sh
docker build -t tado-mcp:swift swift/
PARITY_IMAGE=tado-mcp:swift PARITY_SCOPE=skeleton npx vitest run -c parity/vitest.config.ts
PARITY_IMAGE=tado-mcp:swift PARITY_PEER_IMAGE=tado-mcp:local PARITY_SCOPE=signin \
  npx vitest run -c parity/vitest.config.ts
```

## How it works

The suite makes a Docker network where a fake tado (`test/fakeTado.ts`, the unit tests' own,
behind `fake/server.ts`) answers to `login.tado.com`, `my.tado.com`, `hops.tado.com` and the rest,
over HTTPS with a CA made for that run. A server under test therefore needs no setting that points
it somewhere other than tado, and none should be added. It does need to:

- read the settings in `src/config.ts`, listen on `PORT`, and answer `/healthz`;
- trust the CA it's given: `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and
  `/etc/ssl/certs/ca-certificates.crt` all lead to it;
- log JSON lines to stdout, with the audit fields in `src/audit/audit.ts`;
- exit with code 0 on `SIGTERM`.

There's no way to move a container's clock, so tests seal their own expired or unusual tokens with
the test key. Each test uses its own tado account and client address, so caches, quotas and limits
don't leak from one to the next.

## Golden files

`golden/server.json` is the server's instructions and `tools/list`. After changing a tool:

```sh
npx tsx parity/golden/generate.ts
npx vitest run -c parity/vitest.golden.config.ts   # golden files match src/, no Docker needed
```

`golden/tokens.json` has tokens of every kind sealed by the TypeScript `TokenSealer`, what's inside
each, and tokens that must be refused. They stand for the ones clients already hold, so a new
implementation has to open them. **Don't regenerate them to make a test pass**: if they stop
opening, so will every real sign-in. `--tokens` rewrites them, for adding a new case.

The key they're sealed with (`support/testKey.ts`) is public. Never use it on a real server.

## Where servers may differ

- A server may refuse odd spellings of loopback redirect URIs (`http://LOCALHOST/`) that the
  TypeScript one accepts. It may never accept one that a browser would take elsewhere.
- A server may leave out `listChanged: false` in its tools capability: absent means the same.
- `subscriptions/listen` may complete at once or be refused with 400, but not stay open.
- The wording of OAuth error descriptions isn't checked, only the error codes.

## Not covered

- Each tool's answers in detail: the unit tests in `test/tools/` do that, and porting a tool means
  porting its tests. The kit has one read and one write to prove the plumbing.
- The endpoint limits on `/authorize` and `/token` (100 per address in 15 minutes); `/register`'s
  is tested.
- Data races inside a server. The racing tests make them likely to show, but the Swift port also
  needs its own tests under the thread sanitizer.
- The official MCP conformance suite, which is run separately.
