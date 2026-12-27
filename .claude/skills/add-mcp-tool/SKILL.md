---
name: add-mcp-tool
description: Add a new read or write MCP tool to tado-mcp end to end, from the tado endpoint through cache, quota, registration, tests, README row and npm run check.
---

# Add an MCP tool

Read `CLAUDE.md` first: its rules (reads only GET, writes explicit, no secrets in logs, budget tado
calls, no "tado" in tool names) are not optional. `docs/tado-api.md` lists the endpoints already
in use and the quirks found live; `docs/tools.md` is the catalogue you'll update.

## 0. Check it fits

- **Find the endpoint** in `docs/tado-api.md`, or in the community references it links
  (`HeeroML/ha-tado-x` `docs/API.md`, `banter240/tado_hijack` `docs/tadox_api_collection.json`).
  tado X data is on `hops` (rooms, devices, schedules, hot water), `my` (`/me`, homes, presence,
  weather, phones, day reports) or `minder` (running times). Classic v3+ `zones/{id}/state`
  endpoints don't apply to tado X.
- **Cost it.** Standard accounts get 100 calls a day shared with every app. Prefer a bulk endpoint
  (hops `rooms` has every room) and never loop over rooms. If the only way is one call per room,
  make the tool take one room and say the cost in its description.
- **Writes** need Adam's approval for the kind of change (the approved set is in `CLAUDE.md` rule
  1). Anything new, bulk or hard to undo: stop and ask.
- **Name** it task-shaped, snake_case: reads start with `get_` or `list_` (a test enforces this
  against `readOnlyHint`), writes with a verb such as `set_`, `resume_`, `boost_`. Never `tado`.

## 1. Cache kind

Pick the `CacheKind` in `src/tado/cache.ts` that matches how fast the data changes. If none fits,
add one to the union and to `LIFETIMES` as `[standard, subscription]` ms, scaled to the quota
(compare `roomState` 15 min / 2 min and `topology` 24 h / 6 h). Keys look like
`<what>:<homeId>[:<roomId>][:<date>]`: ids only, never tokens or emails.

## 2. Module (`src/tools/<area>.ts`)

Add to an existing module when it's the same area, or create one exporting a `ToolModule` and add
it to `defaultToolModules` in `src/tools/index.ts`.

```ts
const Response = z.object({ ... }); // only what you report; lenient (.nullish().catch()) where
                                    // community sources disagree on the shape

server.registerTool(
  'get_<noun>',
  {
    title: 'Get <noun>',
    description: 'What it returns, units (°C, %), times local to the home, and what it costs in ' +
      'tado API calls (e.g. "Costs at most one tado API call; answers are cached.").',
    inputSchema: z.object({ homeId: homeIdInput, roomId: roomIdInput }), // .describe() and bound everything
    annotations: READ_ONLY,
  },
  ({ homeId, roomId }) =>
    runTool(context, 'get_<noun>', async () => {
      const home = resolveHome(context, homeId);
      const result = await cached(context, '<kind>', `<what>:${home.id}`, async () =>
        parse(Response, await context.tado.get('hops', `homes/${id(home.id)}/<path>`)),
      );
      return jsonResult(
        { homeId: home.id, ...shape(result.value), ...freshness(result) },
        { tadoCalls: result.fromCache ? 0 : 1 }, // audit facts: counts, flags. No ids/temps/presence.
      );
    }),
);
```

- Every id goes through `id()` before it enters a path. Never build URLs any other way.
- Errors the model can act on are tool results: throw `TadoError('invalid', '<our message>')` for
  bad input; catch `rejected` (other 4xx) where you know why (e.g. 422) and say what to do. Never
  pass tado's own error text through.
- Results are objects (not top-level arrays), with ids the other tools accept.

### Writes, additionally

- `annotations: WRITE` (easy to undo, ends by itself) or `WRITE_DESTRUCTIVE` (replaces something,
  or stays until resumed). Pass `{ write: true }` as `runTool`'s last argument.
- Read the before state first (also proves the id exists). Pass `ASK_TADO_NOW` as `maxAgeMs` for
  state people change often (rooms, presence, hot water), 5 minutes for settings changed rarely.
- Send exactly one `context.tado.send(method, host, path, body)`. Never retry.
- Default to ending at the next schedule change where tado allows a termination.
- `forget(context, [kind, key])` the entries the write changes; don't refetch. On a failed write,
  forget too unless it was `rate_limited` (nothing was sent).
- Return `previous` (and `previousAsOf`) plus an `undo` hint in this tool's own terms.
- Description says "Ask the user before calling", what it changes and how long for.

## 3. Tests (`test/tools/<area>.test.ts`)

Use `connect()` from `test/tools/harness.ts`. Fixtures go in `tado.state.fixtures` keyed
`"<host> <path>"` (e.g. `` `hops /homes/${HOME_ID}/rooms` ``, `` `my /api/v2/homes/${HOME_ID}/state` ``),
shaped like tado's real answers; reuse or add to `test/tools/fixtures.ts`. Cover:

- the happy path, asserting `tado.state.apiCalls`;
- a second call served from cache (calls unchanged), and expiry by moving `clock.now` on;
- `stale: true` when the quota is out (`rateLimited()` fixture) and a cached entry exists;
- `expectNoSecrets(lines, [...values you returned])`: no tokens, emails, temperatures or presence
  in logs, and the audit line holds no ids or temperatures;
- error paths: unknown home (`connect({ homes })`), 404, 422/`rejected`, bad input.

For writes also assert `tado.state.writes` (method, host, path, body), that `previous` and
`undo` are right, that the cache was forgotten (the next read costs a call), and that a quota
refusal sends nothing. A `"<METHOD> <host> <path>"` fixture makes a write answer something other
than 204. Add the tool to the annotations test in `test/tools/heatingControl.test.ts` or your area's.

Iterate with `npx vitest run test/tools/<area>.test.ts`.

## 4. Docs

- `README.md`: a row in the read or write tool table.
- `docs/tools.md`: a row with module, tado calls, cache kind (and undo for writes).
- `docs/tado-api.md`: the endpoint, if new, and any quirk you found.
- `CLAUDE.md` Layout: the module and tool name.
- `SERVER_INSTRUCTIONS` in `src/mcp/server.ts`: check it still reads true.

## 5. Gate and ship

```sh
npx tsx parity/golden/generate.ts   # the golden tools/list (parity/README.md)
npm run format && npm run check
```

Open the PR (it must pass CI on Node 22 and 24). After merge and deploy (`deploy-and-verify`
skill), live-test the tool with the `live-test-tools` skill and record what was verified in
`docs/tado-api.md`.
