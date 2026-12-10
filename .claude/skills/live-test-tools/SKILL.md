---
name: live-test-tools
description: Live-test tado-mcp tools against the real deployed server and a real tado X home after a deploy, with minimal reversible writes that restore the original state.
---

# Live-test tools against a real home

Unit tests run against `test/fakeTado.ts`. A live test checks what fakes can't: that tado X
really accepts the path and body, and that the result means what the tool says. Several write
endpoints in `docs/tado-api.md` are still marked unverified.

## Who can run it

Live tests go through an MCP client signed in to the deployed server (e.g. a claude.ai custom
connector pointing at `https://mcp.example.com/mcp`). A cloud coding session usually has no such
connector and can't sign in itself (sign-in needs the passphrase and a person approving in tado),
so: if you have the server's tools, run the test; if not, write the exact test plan (tools,
arguments, expected answers, restore steps) and hand it to whoever does.

After a deploy that adds or changes tools, the client must **refresh the connector** (reconnect,
or start a new chat) to see the new tool list. A missing tool is usually a stale list, not a
failed deploy: check `/healthz` reports the new revision first (`deploy-and-verify` skill).

## Rules

- **Quota first.** Call `get_api_usage` before and after. On a standard account (100 a day) keep
  a test to a handful of calls; reads are usually served from cache.
- **The people in the home come first.** Don't leave the heating or hot water in a different state
  from how you found it. Don't test at night or when someone has asked not to.
- **Minimal and reversible.** Change one room, by a small amount (e.g. +0.5 °C), with a short
  timer (`until: "timer", durationMinutes: 5`) rather than until resumed. Prefer the
  no-op write-back for `set_schedule` (write `get_schedule`'s day back unchanged).
- **Record the before state** from the write's own `previous` answer (and a read just before),
  then **restore** with its `undo` hint, then **read again** to confirm. A write result only says
  tado accepted it; the follow-up read (after the cache was forgotten) shows what happened.
- **Ask before** whole-home writes (`boost_heating`, `turn_off_heating`, `resume_schedule` with no
  room), presence changes and hot water setpoints. Do these only with the person's go-ahead, and
  restore straight away.
- **Never retry a write** that errored with "may or may not have been made": read the state
  first.

## Steps

1. `get_api_usage`, `list_homes`, `list_rooms`: pick one room to test with.
2. Reads: call each new or changed read tool once and check the shape and units against the
   description. Call it again and check it's served from cache (same `asOf`).
3. For each write:
   1. Read the current state (`get_room_state`, `get_schedule`, `get_presence`,
      `get_hot_water_state`).
   2. Make the smallest change, with an end time where the tool allows one.
   3. Read again: the state should show the change (mode `manual`, the new target, etc.).
   4. Undo with the result's `undo` hint (or `previousBlocks` for `set_schedule`).
   5. Read again: back to the before state (mode `schedule`, original target, next change).
4. `get_api_usage` again: note how many calls the test spent.

Known checks worth repeating after a change in these areas:

| Tool / action                | Expect                                                                  |
| ---------------------------- | ----------------------------------------------------------------------- |
| `set_hot_water` `stop_boost` | back to `SCHEDULE_ON`/`SCHEDULE_OFF` with a next change, not manual OFF |
| `get_room_history`           | first point at 00:00 local, last block ends `24:00`                     |
| `get_heating_time`           | per-room ids match `list_rooms`                                         |
| `set_schedule` write-back    | the day is unchanged afterwards                                         |

## Reporting

Report pass/fail per tool, the calls spent, and that the home was restored. Then mark newly
verified endpoints in `docs/tado-api.md` and add any quirk found. Live results hold real home
data: don't put room names, temperatures, presence, home ids or emails in PRs, commits, issues or
the public repo.
