# tado X API notes

What this server relies on from tado's (unofficial, undocumented) API, and what live tests taught
us. tado publishes no API reference; the best community sources are
[`HeeroML/ha-tado-x` `docs/API.md`](https://github.com/HeeroML/ha-tado-x) and
[`banter240/tado_hijack`](https://github.com/banter240/tado_hijack)
(`docs/tadox_api_collection.json`). Anything marked **verified** was confirmed against a real tado
X home; anything else comes from those sources and the tests' fixtures follow them.

## Hosts

Every base URL lives in `src/tado/urls.ts`. `TadoApi` only calls these, over HTTPS, with
`redirect: 'error'`, and checks each built URL stays under its base.

| Host                                    | `TadoApi` host | What for                                                                         |
| --------------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `https://login.tado.com/oauth2/`        | (`auth.ts`)    | Device-code sign-in and token refresh                                            |
| `https://my.tado.com/api/v2/`           | `my`           | `/me`, home details, presence, weather, phones, day reports (shared with v3+)    |
| `https://hops.tado.com/`                | `hops`         | tado X only: rooms, devices, schedules, manual control, quick actions, hot water |
| `https://minder.tado.com/v1/`           | `minder`       | Heating running times per day                                                    |
| `https://ext.api.tado.com/apps/`        | `graphql`      | The app's GraphQL API: only `identifyDevice`, as `identify_device`'s fallback    |
| `https://energy-insights.tado.com/api/` | `energy`       | Energy IQ: tariffs and meter readings (reads verified live, writes not)          |

A home is tado X when `my` `homes/{id}` answers `generation: "LINE_X"`. Sign-in keeps only those
homes (at most 10 are checked, one call each).

## Sign-in and tokens

- Since March 2025 tado only supports the **device-code grant**: `POST device_authorize`
  (`client_id`, `scope=offline_access`) then poll `POST token` with
  `grant_type=urn:ietf:params:oauth:grant-type:device_code`. The answers `authorization_pending`,
  `slow_down`, `access_denied` and `expired_token` follow RFC 8628.
- The client id is tado's public one (no secret), in `urls.ts`, overridable with
  `TADO_CLIENT_ID`.
- Access tokens last about 10 minutes (`expires_in` ~599).
- **Refresh tokens rotate**: using one revokes it and returns a new one. They last up to 30 days.
  Spending one twice (two racing refreshes) signs the user out. See
  [architecture.md](architecture.md#the-rotation-mirror) for how the server copes.

## Quota

- Per **account**, per day: 100 calls on a standard account, 20,000 with a tado subscription
  (Auto-Assist). Every app on the account (tado's own app, Home Assistant, HomeKit bridges, this
  server) shares it.
- Every response carries `ratelimit-policy: "perday";q=<limit>;w=86400` and
  `ratelimit: "perday";r=<remaining>[;t=<seconds to refill>]`. `QuotaTracker` (`src/tado/quota.ts`)
  reads them; `r=0` or a 429 blocks further calls until the refill.
- Cache lifetimes (`LIFETIMES`, `src/tado/cache.ts`) have one value for each quota. A daily limit
  of 20,000 or more counts as a subscription.

## Endpoints used

`{home}` and `{room}` are numeric ids, validated with `id()` before they go into a path. hops room
ids are the `roomId` every tool uses; my.tado.com `zones/{room}` and minder `zones[].id` use the
same numbers (**verified**).

### Reads

| Endpoint                                                       | Tool(s)                                            | Cache kind                      |
| -------------------------------------------------------------- | -------------------------------------------------- | ------------------------------- |
| `my` `GET me`                                                  | sign-in                                            | none                            |
| `my` `GET homes/{home}`                                        | sign-in                                            | none                            |
| `hops` `GET homes/{home}/roomsAndDevices`                      | `list_rooms`, device write "before"                | `topology`                      |
| `hops` `GET homes/{home}/rooms`                                | `get_room_state`, write "before"                   | `roomState`                     |
| `hops` `GET homes/{home}/rooms/{room}/schedule`                | `get_schedule`, `set_schedule`                     | `schedule`                      |
| `hops` `GET homes/{home}/settings/away/rooms/{room}`           | `get_away_temperature`, write "before"             | `awaySettings`                  |
| `hops` `GET homes/{home}/settings/holidayMode`                 | `get_holiday_mode`, `set_holiday_mode`             | `holidayMode`                   |
| `hops` `GET homes/{home}/features`                             | `get_home_features`                                | `homeSettings`                  |
| `hops` `GET homes/{home}/settings/flowTemperatureOptimization` | `get_flow_temperature`, `set_flow_temperature`     | `homeSettings`                  |
| `my` `GET homes/{home}/zones/{room}/dayReport?date=`           | `get_room_history`                                 | `dayReportRecent` / `Past`      |
| `minder` `GET homes/{home}/runningTimes?from=&to=`             | `get_heating_time` (**verified**)                  | `heatingTime` / `dayReportPast` |
| `my` `GET homes/{home}/weather`                                | `get_weather`                                      | `weather`                       |
| `hops` `GET homes/{home}/airComfort`                           | `get_air_comfort`                                  | `airComfort`                    |
| `my` `GET homes/{home}/state`                                  | `get_presence`, `set_presence`                     | `presence`                      |
| `my` `GET homes/{home}/mobileDevices`                          | `get_presence`                                     | `phones`                        |
| `hops` `GET homes/{home}/programmer/domesticHotWater/state`    | `get_hot_water_state`, `set_hot_water`             | `hotWater`                      |
| `hops` `GET homes/{home}/programmer/domesticHotWater/schedule` | `get_hot_water_schedule`, `set_hot_water_schedule` | `schedule`                      |
| `energy` `GET homes/{home}/tariffs`                            | `get_energy_tariffs`, `delete_energy_tariff`       | `energy`                        |
| `energy` `GET homes/{home}/meterReadings`                      | `get_meter_readings`, `delete_meter_reading`       | `energy`                        |

### Writes

"Verified" means a live test on a real tado X home confirmed the call does what the tool says.
The others follow the community sources; confirm them the first time they're used for real and
update this table.

| Endpoint                                                                                    | Tool                                        | Verified   |
| ------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------- |
| `hops` `POST homes/{home}/rooms/{room}/manualControl`                                       | `set_room_temperature`                      | yes        |
| `hops` `DELETE homes/{home}/rooms/{room}/manualControl`                                     | `resume_schedule` (one room)                | yes        |
| `hops` `POST homes/{home}/quickActions/resumeSchedule`                                      | `resume_schedule` (all rooms)               | no         |
| `hops` `POST` / `DELETE homes/{home}/rooms/{room}/openWindow`                               | `set_open_window`                           | partly     |
| `hops` `POST homes/{home}/quickActions/boost`                                               | `boost_heating`                             | no         |
| `hops` `POST homes/{home}/quickActions/allOff`                                              | `turn_off_heating`                          | no         |
| `hops` `POST homes/{home}/rooms/{room}/schedule`                                            | `set_schedule`                              | yes        |
| `hops` `PUT homes/{home}/programmer/domesticHotWater/schedule`                              | `set_hot_water_schedule`                    | yes        |
| `hops` `PUT homes/{home}/settings/away/rooms/{room}`                                        | `set_away_temperature`                      | yes        |
| `hops` `PATCH homes/{home}/roomsAndDevices/devices/{serial}` `{temperatureOffset}`          | `set_temperature_offset`                    | yes        |
| `hops` `PATCH homes/{home}/roomsAndDevices/devices/{serial}` `{childLockEnabled}`           | `set_child_lock`                            | yes        |
| `hops` `PATCH homes/{home}/roomsAndDevices/rooms/{room}` `{deviceManualControlTermination}` | `set_manual_control_default`                | yes        |
| `hops` `POST homes/{home}/roomsAndDevices/devices/{serial}/identify`                        | `identify_device`                           | no (fails) |
| `graphql` `POST graphql` `identifyDevice` mutation                                          | `identify_device` (fallback)                | yes        |
| `hops` `PATCH homes/{home}/settings/holidayMode`                                            | `set_holiday_mode`                          | yes        |
| `my` `PUT homes/{home}/presenceLock` `{homePresence}` / `DELETE`                            | `set_presence`                              | no         |
| `hops` `POST homes/{home}/programmer/domesticHotWater/boost` `{boost:"ON"}`                 | `set_hot_water` boost                       | yes        |
| `hops` `POST homes/{home}/programmer/domesticHotWater/resumeSchedule`                       | `set_hot_water` stop_boost, resume_schedule | yes        |
| `hops` `POST homes/{home}/programmer/domesticHotWater/manualControl` `{setpoint}`           | `set_hot_water` setpoint                    | no         |
| `energy` `POST homes/{home}/tariffs`                                                        | `add_energy_tariff`                         | yes        |
| `energy` `DELETE homes/{home}/tariffs/{tariffId}`                                           | `delete_energy_tariff`                      | yes        |
| `energy` `POST homes/{home}/meterReadings`                                                  | `add_meter_reading`                         | yes        |
| `energy` `DELETE homes/{home}/meterReadings/{readingId}`                                    | `delete_meter_reading`                      | yes        |
| `hops` `PATCH homes/{home}/settings/flowTemperatureOptimization`                            | `set_flow_temperature`                      | no         |

Body shapes:

- **manualControl**: `{ setting: { power: 'ON', isBoost: false, temperature: { value } } |
{ power: 'OFF' }, termination: { type: 'NEXT_TIME_BLOCK' | 'TIMER' | 'MANUAL',
durationInSeconds? } }`. `TIMER` with `durationInSeconds` and `DELETE manualControl` were
  verified.
- **schedule**: `{ dayType, daySchedule: [{ dayType, start: 'HH:MM', end: 'HH:MM' | '24:00',
setting }] }`, one whole day per call. Writing back an unchanged day leaves it unchanged
  (verified).
- **hot water schedule**: `PUT` (not POST as for rooms) `{ dayType, daySchedule: [{ start,
end, power: 'ON' | 'OFF' }] }`, one whole day per call, no `dayType` inside the blocks and no
  temperature. Source: `banter240/tado_hijack` `docs/tadox_api_collection.json` (recorded 204),
  which also shows adjacent blocks of the same power are accepted. Verified 2026-12-11: writing
  back an unchanged day was accepted and left it unchanged.
- **away settings** (per room): GET answers `{ roomId, mode: 'ON' | 'OFF', awayTemperatureCelsius,
preheatingLevel }`; PUT takes the same without `roomId`. Sources: `mattdavis90/node-tado-client`
  (`get`/`setAwayConfiguration`) and `rleatherb/ha-tado-x-enhanced`, which sends a null
  temperature for OFF and always sends `preheatingLevel` (e.g. `BALANCE`). An older fixture shows
  OFF with `0` and no `preheatingLevel`, so both are read leniently. The accepted temperature
  range and steps are unknown; the tool allows 5–25 °C in 0.1 °C steps. Verified 2026-12-11: GET
  shape as above, and a PUT of mode ON with the same temperature and preheating level was accepted
  and read back unchanged. Verified 2026-12-24: OFF as the tool sends it was accepted and read back
  as `mode: OFF` with a null temperature, and ON with the earlier temperature put it back.
- **holiday mode** (needs Auto-Assist): GET answers `{ enabled, active, startDate, endDate,
roomSettings, hotWaterSettings }` (ISO times in UTC), or `{}` when no holiday was ever set; a
  404 is treated as "not available" (no subscription). PATCH takes only `{ enabled }`, or
  `{ enabled, startDate, endDate }` to change dates; boundaries must be on the hour or half hour.
  Only source: `rleatherb/ha-tado-x-enhanced` (`api.py` `get`/`set_holiday_mode`), which warns
  that echoing the GET (with `active`) can fail silently and that tado can acknowledge a date
  change without applying it, so `set_holiday_mode` always reads back. The same source reports
  that tado can leave hot water OFF (not back on its schedule) after a holiday ends. The room and
  hot water settings' shape is undocumented, so they're passed through. Verified 2026-12-11: with no
  holiday ever set, GET answers no dates but does carry `roomSettings` and `hotWaterSettings`;
  booking a far-future holiday with `{ enabled, startDate, endDate }` and cancelling it with
  `{ enabled: false }` both stuck on read-back. Cancelling keeps the dates.
- **features**: GET answers `{ availableFeatures: string[] }` (e.g. `geofencing`,
  `openWindowDetection`, `careAndProtect`). Sources: `mattdavis90/node-tado-client` types;
  `banter240/tado_hijack` and `HeeroML/ha-tado-x` list the endpoint with no captured answer.
  Read leniently: non-strings are dropped, other fields ignored. Verified 2026-12-11 (e.g.
  `adaptiveHeating`, `hydronicBalancing` too).
- **flow temperature optimisation**: GET answers `{ maxFlowTemperature, maxFlowTemperatureConstraints:
{ min, max }, openThermDeviceSerialNumber, hasMultipleBoilerControlDevices, autoAdaptation:
{ enabled, maxFlowTemperature } }` (°C; `autoAdaptation.maxFlowTemperature` may be null). The
  serial number is never returned by a tool. tado answers **404 when the home has no
  OpenTherm-connected boiler control** (`HeeroML/ha-tado-x` `docs/API.md`): `get_flow_temperature`
  reports `available: false` and caches it. PATCH takes `{ maxFlowTemperature }` and/or
  `{ autoAdaptation: { enabled } }`. Sources: `banter240/tado_hijack` collection,
  `mattdavis90/node-tado-client` (`tadox.ts`), `rleatherb/ha-tado-x-enhanced` (`api.py`),
  `HeeroML/ha-tado-x`. The 404 path is verified (2026-12-11, a home without OpenTherm); the 200
  shape and PATCH are not.

- **device settings**: `PATCH roomsAndDevices/devices/{serial}` with `{ temperatureOffset }` and/or
  `{ childLockEnabled }`. Sources: `HeeroML/ha-tado-x` `docs/API.md` and
  `banter240/tado_hijack` (both fields in one body). Offset range −9.9 to 9.9 per HeeroML; the
  server limit is unknown. `roomsAndDevices` devices carry `temperatureAsMeasured` and
  `temperatureOffset` (VA04, SU04) and `childLockEnabled` (VA04). Serials are validated with
  `serial()` before they go into a path. Not yet verified live.

- **manual control default**: `PATCH roomsAndDevices/rooms/{room}` with
  `{ deviceManualControlTermination: { type: NEXT_TIME_BLOCK | TIMER | MANUAL, durationInSeconds } }`
  (`durationInSeconds` only for TIMER) sets the room's "manual control ends" setting in the app;
  `roomsAndDevices` already reports it per room (shown by `list_rooms` as `manualControlDefault`).
  Sources: `HeeroML/ha-tado-x` `docs/API.md` (single-source, upstream PR #88) and
  `rleatherb/ha-tado-x-enhanced` `api.py`. Whether tado restricts TIMER durations is unknown.
  Verified 2026-12-11: writing back a room's unchanged TIMER 30-minute setting was accepted.
- **identify a device**: sources disagree. `banter240/tado_hijack` and HeeroML list hops
  `POST roomsAndDevices/devices/{serial}/identify` (no body); `rleatherb/ha-tado-x-enhanced` uses
  the web app's GraphQL at `ext.api.tado.com/apps/graphql`: `mutation IdentifyDevice($deviceId:
ID!) { identifyDevice(deviceId: $deviceId) { success failureReason } }` with deviceId
  `<homeId>:LINE_X:<serial>`. `identify_device` tries hops first and, only on a 404 or 405 (nothing
  happened), GraphQL once; its answer's `via` says which worked. Live 2026-12-11: hops did not
  work and GraphQL did (`via: graphql`, `identified: true`), so each identify costs two calls. Whether GraphQL calls count against the quota is unknown, so like Energy IQ
  they are kept out of `QuotaTracker`.

### Energy IQ (community-sourced; reads verified live)

Energy IQ is tado's gas or electricity cost tracking, worked out from the meter readings and
tariffs the user enters. It lives on its own host, `energy-insights.tado.com/api/`. Sources:
`mattdavis90/node-tado-client` (`src/base.ts`), `rleatherb/ha-tado-x-enhanced`
(`custom_components/tado_x/api.py`) and `HeeroML/ha-tado-x` `docs/API.md` ("minder and Energy
IQ"). Verified 2026-12-11: both GETs answer on a home with no tariffs or readings entered (empty
lists). Verified 2026-12-24: adding a tariff and a meter reading answers the
new id, both show in the lists in the shapes below, and deleting each by id empties the list again.

- **Ids are strings.** Tariff and meter-reading ids are UUID strings (node-tado-client also types
  reading ids as numbers; both are read and answered as strings). They go into paths only after
  `opaqueId()` (`src/tado/api.ts`): letters, digits and hyphens, 1–64 characters.
- **Two list shapes.** node-tado-client sees `{ tariffs: [...] }` and `{ readings: [...] }`;
  ha-tado-x-enhanced treats the answers as bare lists. Both are accepted, every field leniently.
- **Tariffs**: `{ id, homeId, unit: 'm3' | 'kWh', startDate: 'YYYY-MM-DD', endDate?,
tariffInCents, lastUpdated }`. POST takes `{ unit, startDate, endDate?, tariffInCents }`.
  `tariffInCents` is the price per unit in the currency's minor unit. HeeroML sends whole cents
  (rounded half up), node-tado-client any number; the tool sends 2 decimals and, on a 400/422,
  suggests a whole number.
- **Meter readings**: `{ id, homeId, reading, date: 'YYYY-MM-DD' }`. POST takes `{ date,
reading }` (a whole number) and answers the new reading with its `id`.
- **Errors as 2xx** (HeeroML only): tado may answer a refused POST with a 2xx carrying a
  `message` and no `id`. The tools treat that as refused (nothing saved) and never pass tado's
  text on.
- **Quota**: unknown whether energy-insights calls count against the daily quota. `TadoApi` keeps
  them apart (`QUOTA_HOSTS` in `src/tado/api.ts`): their `ratelimit` headers and 429s neither
  block nor overwrite the tado quota, and a used-up tado quota doesn't stop them. A 429 from
  energy-insights is still a `rate_limited` tool error, and cached lists are served stale.

## Quirks found in live tests

- **Day reports start before midnight.** `dayReport` for a date begins around 23:45 the previous
  local day and ends at 23:59:59.999. `summariseDay` (`src/tools/history.ts`) trims every series
  to the requested local day and reports the last minute as `24:00`. tado also ends a day's
  setpoint blocks at 23:59 and starts the next day's at 23:59; that last-minute block is dropped.
- **Offline valves look alive.** While a room's valve is offline, hops `rooms` and
  `roomsAndDevices` keep answering its last temperature and humidity, and a heating power of 0,
  with no timestamp: only `connection.state` gives it away. minder `runningTimes` drops the room
  from `zones` on offline days, after first reporting 0 for a day or so. `dayReport` is honest
  about readings (none, plus `MEASURING_DEVICE_DISCONNECTED` stripes) but shows no call for heat;
  its setpoints still come from tado's side. `airComfort` answers null levels. The tools report
  all of these as unknown (**verified** 2026-12-24).
- **Schedules end at `24:00`.** Room and hot water schedules use `HH:MM` with `24:00` for the end
  of the day. `set_schedule` requires 00:00 to 24:00 with no gaps and rounds to 0.1 °C. If tado
  ever stored finer temperatures, writing `previousBlocks` back would be refused (none seen yet).
- **Hot water boost OFF is a trap.** `POST domesticHotWater/boost {"boost":"OFF"}` leaves a manual
  OFF with no end, not the schedule. `stop_boost` posts `resumeSchedule` instead (verified: state
  returns to `SCHEDULE_OFF` with a next change).
- **No hot water history or relay signal.** tado X documents no hot water history (minder
  `runningTimes` is rooms only) and no live call-for-heat or receiver relay state. The hot water
  state is only schedule / boost / manual and the setpoint. `get_hot_water_schedule` is the plan,
  not a record of when the water heated.
- **Hot water shapes vary.** Community sources disagree on `domesticHotWater/state`
  (`nextStateChange` as a string or an object), so everything but `state` is parsed leniently.
  A 404 means the home has no tado-controlled hot water; tools say so instead of failing.
- **No per-room boost on tado X.** `quickActions/boost` boosts every room for 30 minutes.
- **Open window mode** can only be turned on after tado has detected an open window in the room.
  Sources say tado refuses otherwise (mapped to an `invalid` result), but live (2026-12-24) the
  `POST` answered 2xx and changed nothing, and so did a `DELETE` with the mode already off. So
  `set_open_window` reads the rooms back and answers `invalid` when the mode did not change.
- **A hot water boost's end** (`nextStateChange` while `BOOST`) comes with nanoseconds; tools
  report it in whole seconds like other times.
- **Presence auto needs a subscription.** `presenceLocked` is absent from `homes/{home}/state`
  without Auto-Assist, and `DELETE presenceLock` may be refused. tado then never switches presence
  by itself, so `get_presence` reports `manual` (community-sourced: PyTado's `get_home_state`).
- **Bulk where possible.** `hops rooms` returns every room's live state in one call;
  `runningTimes` covers up to 31 days and all rooms in one call. `dayReport` is one call per room
  per day, so it is the most expensive read.
