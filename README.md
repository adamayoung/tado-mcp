# tado MCP

An [MCP](https://modelcontextprotocol.io) server for [tado°](https://www.tado.com) **tado X**
smart heating: homes, rooms, temperatures, schedules and more. It speaks the Streamable HTTP
transport on a single URL, `/mcp`, and stores no credentials.

Read tools and write tools are live. Writes return the previous state so they're easy to undo, and
a manual setting ends at the next schedule change by default.

## Tools

| Tool                     | What it does                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_homes`             | tado X homes on the account, with a `homeId` for the other tools. No tado calls.                                                                  |
| `list_rooms`             | Rooms with a `roomId`, their devices (serial, model, connection, battery, measured temperature, offset, child lock) and the bridge.               |
| `get_room_state`         | Live temperature, humidity, target, heating power, manual/boost, open window; all rooms in one call. Offline rooms show last known readings only. |
| `get_schedule`           | One room's weekly schedule: time blocks per day with power and target temperature.                                                                |
| `get_away_temperature`   | One room's away setting: the temperature it's kept at while nobody is home, or off.                                                               |
| `get_holiday_mode`       | Holiday mode: on or off, start and end (local), status (scheduled, active, ended). Needs Auto-Assist.                                             |
| `get_room_history`       | One room's day: hourly temperature and humidity, heating periods, setpoints, events.                                                              |
| `get_heating_time`       | Minutes the heating ran per day, whole home and per room, up to 31 days at once. Lists rooms with missing data.                                   |
| `get_weather`            | Outside temperature, solar intensity and condition at the home.                                                                                   |
| `get_presence`           | Home or away, auto (geofencing) or manual, and which tracked phones are home.                                                                     |
| `get_air_comfort`        | Air freshness, last open window, and each room's temperature/humidity comfort.                                                                    |
| `get_hot_water_state`    | Hot water on or off, schedule/boost/manual, setpoint and next change.                                                                             |
| `get_hot_water_schedule` | Hot water weekly ON/OFF schedule: periods per day, times on and hours on per day and week.                                                        |
| `get_energy_tariffs`     | Energy IQ tariffs (gas/electricity price per m³ or kWh, in pence/cents) with their dates.                                                         |
| `get_meter_readings`     | Energy IQ meter readings entered for the home, newest first.                                                                                      |
| `get_api_usage`          | The account's daily tado API quota: limit, calls left, when it refills.                                                                           |
| `get_home_features`      | Optional features the home has (e.g. geofencing, open window detection, care & protect).                                                          |
| `get_flow_temperature`   | Boiler flow temperature cap and its allowed range, and auto-adaptation. Needs OpenTherm.                                                          |

Write tools (they change your heating; MCP clients ask before calling them):

| Tool                         | What it does                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `set_room_temperature`       | Set one room to a temperature or off, until the next schedule change, for N minutes, or until resumed.                    |
| `resume_schedule`            | End manual control and boost in one room, or every room.                                                                  |
| `set_open_window`            | Turn a room's open window mode on (after tado detects one) or off; reads the room back to confirm.                        |
| `boost_heating`              | Boost every room for 30 minutes (tado X has no per-room boost).                                                           |
| `turn_off_heating`           | Turn every room off until resumed.                                                                                        |
| `set_presence`               | Set the home to HOME or AWAY by hand, or back to auto (geofencing).                                                       |
| `set_hot_water`              | Boost hot water (60 min), stop a boost, set a temperature, or resume the schedule.                                        |
| `set_schedule`               | Replace one day of a room's weekly schedule (00:00–24:00); returns the old blocks to undo.                                |
| `set_hot_water_schedule`     | Replace one day of the hot water's weekly ON/OFF schedule (00:00–24:00); returns the old blocks to undo.                  |
| `set_away_temperature`       | Set one room's away temperature (5–25 °C) or no heating while away; returns the old setting to undo.                      |
| `set_temperature_offset`     | Correct a valve's or sensor's reading by −9.9 to 9.9 °C; returns the old offset to undo.                                  |
| `set_child_lock`             | Lock or unlock a radiator valve's buttons; returns the old lock to undo.                                                  |
| `set_manual_control_default` | Set how long a by-hand change in a room lasts (next schedule change, a timer, or until resumed); returns the old setting. |
| `identify_device`            | Make a device flash its light so you can find it. Changes nothing.                                                        |
| `set_holiday_mode`           | Book, change or cancel holiday mode (local times, half-hour steps); reads it back to confirm it saved.                    |
| `add_energy_tariff`          | Add an Energy IQ tariff (price per m³ or kWh from a start date); undo with `delete_energy_tariff`.                        |
| `delete_energy_tariff`       | Delete an Energy IQ tariff; returns it so it can be added back.                                                           |
| `add_meter_reading`          | Add a meter reading (today by default, never in the future); undo with `delete_meter_reading`.                            |
| `delete_meter_reading`       | Delete a meter reading; returns it so it can be added back.                                                               |
| `set_flow_temperature`       | Set the boiler flow temperature cap and/or auto-adaptation (OpenTherm); returns the old setting to undo.                  |

tado limits API calls per account per day (100, or 20,000 with a tado subscription), shared by
every app on the account. The server reads tado's `ratelimit` headers on every call, stops calling
once tado says the quota is used up, and caches answers so most questions cost 0 or 1 calls.
[docs/tools.md](docs/tools.md) lists each tool's cost and cache lifetime.

## Endpoints

| Path                                                 | Purpose                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| `POST /mcp`                                          | MCP (stateless, JSON responses), bearer token from our OAuth |
| `GET /healthz`                                       | Health check: `{ status, version, revision? }`               |
| `/.well-known/oauth-*`, `/register`, `/authorize`, … | OAuth 2.1 server                                             |
| `POST /login`, `/login/poll`, `/login/complete`      | Sign-in: passphrase, then tado's device-code approval        |

## Connecting

Add a custom connector with the URL `https://mcp.example.com/mcp` (Claude.ai, Desktop and mobile),
or for Claude Code:

```sh
claude mcp add --transport http tado https://mcp.example.com/mcp
```

Then sign in: enter the server's sign-in passphrase, open the tado link and approve the request
there (check the code matches). You're sent back to your app. tado's password never reaches this
server, and there is no Basic auth option, because tado's tokens rotate on every refresh.

## How sign-in and tokens work

- tado only supports the OAuth device-code flow (since March 2025). Our sign-in page starts it,
  shows tado's code and link, and waits for the approval.
- The tado account's email must be in `ALLOWED_USERS`. It's checked at sign-in, at every token
  refresh and on every MCP request. The page shows the same message for "not allowed" as for a
  declined sign-in.
- Nothing is stored server-side. Our tokens are AES-256-GCM envelopes sealed with
  `OAUTH_TOKEN_KEY`: the access token carries tado's access token and expires just before it; the
  refresh token carries tado's refresh token.
- tado rotates refresh tokens: each refresh revokes the old one. So each refresh here does exactly
  one tado refresh and returns the new pair. A refresh token presented twice within 5 minutes (a
  client racing itself) gets the same answer instead of spending tado's token twice.
- Logs hold metadata only: no emails, tokens, codes, temperatures or presence. One `audit` line is
  written per tool call and per sign-in event.

## Configuration

See [`.env.example`](.env.example). The main settings:

| Variable                                 | Purpose                                                           |
| ---------------------------------------- | ----------------------------------------------------------------- |
| `PUBLIC_URL`                             | The origin clients use; the MCP URL is `PUBLIC_URL/mcp`.          |
| `OAUTH_TOKEN_KEY`                        | Secret. 32 random bytes, base64. Seals every token.               |
| `SIGNIN_PASSPHRASE`                      | Secret. Asked for on the sign-in page, at least 12 characters.    |
| `ALLOWED_USERS`                          | tado account emails allowed in.                                   |
| `ALLOWED_HOSTS`                          | Host headers accepted on `/mcp`.                                  |
| `OAUTH_REDIRECT_URIS`                    | Extra exact https redirect URIs (Claude's and loopback built in). |
| `READ_CALLS_PER_MINUTE` / `_HOUR`        | Per-account tool call limits.                                     |
| `AUTH_FAILURE_LIMIT` / `_WINDOW_SECONDS` | Failed passphrase attempts allowed per IP.                        |
| `TRUST_PROXY`                            | `loopback` or a hop count (`1` on Azure App Service).             |

## Development

```sh
npm ci
npm run check   # typecheck, lint, format check, tests
npm run dev     # http://localhost:3000 (set PUBLIC_URL, OAUTH_TOKEN_KEY, SIGNIN_PASSPHRASE)
```

The image is built from the `Dockerfile` and published as `ghcr.io/adamayoung/tado-mcp`.

More docs:

- [docs/architecture.md](docs/architecture.md): request flow, sign-in, tokens, quota and caching
- [docs/tado-api.md](docs/tado-api.md): the tado X endpoints used and their quirks
- [docs/tools.md](docs/tools.md): tool catalogue for developers
- [docs/deploy.md](docs/deploy.md): Azure deployment
- [CLAUDE.md](CLAUDE.md) and [`.claude/skills`](.claude/skills): rules and how-tos for coding agents
