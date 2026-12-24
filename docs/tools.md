# Tool catalogue

Every tool, what it costs in tado calls, how it's cached and how to undo a write. The README has
the short user-facing tables; this is the developer reference. Endpoints are in
[tado-api.md](tado-api.md).

All tools take an optional `homeId` (from `list_homes`; can be left out when the account has one
home). Room tools take a `roomId` from `list_rooms` or `get_room_state`. Every answer built from
tado data carries `asOf`, plus `stale: true` when the quota ran out and a cached answer was served.

## Read tools (`READ_ONLY`)

| Tool                     | Module                | tado calls                       | Cache kind (standard / subscription)                              |
| ------------------------ | --------------------- | -------------------------------- | ----------------------------------------------------------------- |
| `list_homes`             | `homes.ts`            | 0 (homes are in the token)       | none                                                              |
| `list_rooms`             | `rooms.ts`            | 0–1                              | `topology` 24 h / 6 h                                             |
| `get_room_state`         | `rooms.ts`            | 0–1 for all rooms                | `roomState` 15 min / 2 min                                        |
| `get_schedule`           | `rooms.ts`            | 0–1 per room                     | `schedule` 24 h / 6 h                                             |
| `get_away_temperature`   | `away.ts`             | 0–1 per room                     | `awaySettings` 24 h / 6 h                                         |
| `get_holiday_mode`       | `holiday.ts`          | 0–1                              | `holidayMode` 60 / 15 min                                         |
| `get_home_features`      | `homeSettings.ts`     | 0–1                              | `homeSettings` 24 h / 6 h                                         |
| `get_flow_temperature`   | `homeSettings.ts`     | 0–1                              | `homeSettings` 24 h / 6 h (a 404 "not available" is cached too)   |
| `get_room_history`       | `history.ts`          | 0–1 per room per day             | `dayReportRecent` 30 / 15 min; `dayReportPast` 30 days            |
| `get_heating_time`       | `history.ts`          | 0–2 for up to 31 days, all rooms | `heatingTime` 60 / 15 min; `dayReportPast` when the range is past |
| `get_weather`            | `weather.ts`          | 0–1                              | `weather` 60 / 15 min                                             |
| `get_air_comfort`        | `weather.ts`          | 0–1                              | `airComfort` 60 / 15 min                                          |
| `get_presence`           | `presence.ts`         | 0–2 (1 without `includePhones`)  | `presence` 15 / 2 min; `phones` 60 / 15 min                       |
| `get_hot_water_state`    | `hotWater.ts`         | 0–1                              | `hotWater` 15 / 2 min                                             |
| `get_hot_water_schedule` | `hotWaterSchedule.ts` | 0–1                              | `schedule` 24 h / 6 h                                             |
| `get_api_usage`          | `usage.ts`            | 0                                | reads `QuotaTracker`                                              |
| `get_energy_tariffs`     | `energy.ts`           | 0–1                              | `energy` 24 h / 6 h                                               |
| `get_meter_readings`     | `energy.ts`           | 0–1                              | `energy` 24 h / 6 h                                               |

Notes:

- `list_rooms` gives each device's `serialNumber` (the id the device writes take), firmware, and
  for valves and sensors `measuredCelsius` (the device's own reading, as of `asOf`, so possibly
  hours old; `lastKnownCelsius` instead when the device is offline), `offsetCelsius` and
  `childLock`.
- `get_room_state` returns every room from one call; ask for all rooms rather than one at a time.
  An offline room (`connected: false`) has null `currentCelsius`, `humidityPercent` and
  `heatingPowerPercent`; tado's leftover readings go in `lastKnown`, with an `offlineNote`.
- `get_heating_time` compares tado's answer with the room list (`roomState` cache) and lists rooms
  without data in `incompleteRooms` (`noDataDates`, `offlineNow`). For one room, a day without
  data is `null`, not 0, and is left out of the average.
- `get_air_comfort` adds a `noReadingNote` when tado has no level for a room.
- `get_room_history` trims tado's day report (which starts ~23:45 the day before) to the local day
  and returns hourly temperature and humidity, heating periods, setpoints and events. Heating
  `minutes` is `null` (unknown) when the valve was offline throughout; `sensorOfflineNote` says so.
- `get_hot_water_schedule` is the plan only. tado X has no hot water history or relay state.
- `get_presence` reports phones as at home or not; never locations. Without a tado subscription
  (`presenceLocked` missing) `mode` is always `manual`, with a `modeNote` saying why.
- `get_energy_tariffs` and `get_meter_readings` read Energy IQ on `energy-insights.tado.com`,
  known from community clients only and not verified live. Prices are in the currency's minor
  unit (pence or cents) per m³ or kWh, as tado's `tariffInCents`. `get_meter_readings` returns
  the newest `limit` (default 20, at most 100) and the `total`.
- `get_flow_temperature` answers `available: false` (not an error) when tado has no OpenTherm
  boiler control for the home (404), and caches that. It never returns the OpenTherm serial.

## Write tools

Every write: annotated `WRITE`, `WRITE_ADD` (adds an entry; not idempotent) or `WRITE_DESTRUCTIVE`, `runTool(..., { write: true })`, reads the
"before" state through the cache (0–1 calls), sends exactly one write (never retried), `forget()`s
the cache entries it changed (also after a failed write, which may have landed, but not after a
quota refusal, which sent nothing), and returns the previous state plus how to undo it.
Room, presence and hot water writes always ask tado for the "before" state (2 calls in all), so the
undo includes changes made in the tado app since the last read. The hot water can't be turned off
by hand through these tools, so when it was off the undo says to use the tado app.
`set_schedule` and `set_hot_water_schedule` re-read a schedule cached more than 5 minutes ago, and refuse to write when the
current day couldn't be passed back as an undo. `set_away_temperature`, `set_temperature_offset`, `set_child_lock` and `set_flow_temperature` also re-read after 5
minutes; `set_away_temperature` sends back the room's current `preheatingLevel` unchanged. `set_holiday_mode` is the one write that reads after writing: tado can answer OK to a holiday PATCH
without saving it, so it re-reads (a GET; the write is never repeated) and returns an error if
the enabled state or dates didn't stick, or `verified: false` if the read-back failed. Presence writes forget room state too (away
temperatures change every room). Hot water `setpoint`, manual presence, away temperatures, temperature offsets and child locks are
the exceptions to "ends at the next schedule change": they hold until changed back. A
temperature offset also forgets room state and air comfort, since it shifts the reported
temperature.

| Tool                         | Annotation          | What it sends                                                                                                                                                                               | Undo                                                                                 |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `set_room_temperature`       | `WRITE`             | manualControl; `until` next_schedule_change (default), timer + `durationMinutes`, or until_resumed; 5–30 °C or off                                                                          | the `undo` hint: `resume_schedule`, or the previous override again                   |
| `resume_schedule`            | `WRITE`             | DELETE manualControl (one room) or quickActions/resumeSchedule (all)                                                                                                                        | set the `previous` rooms again                                                       |
| `set_open_window`            | `WRITE`             | openWindow POST (only after tado detected one) / DELETE                                                                                                                                     | the opposite `active`                                                                |
| `boost_heating`              | `WRITE`             | quickActions/boost: every room, 30 min (no per-room boost on tado X)                                                                                                                        | the `undo` hint: `resume_schedule` without `roomId`, then any manual overrides again |
| `turn_off_heating`           | `WRITE_DESTRUCTIVE` | quickActions/allOff, until resumed                                                                                                                                                          | the `undo` hint: `resume_schedule` without `roomId`, then any manual overrides again |
| `set_schedule`               | `WRITE_DESTRUCTIVE` | one whole day of one room, 00:00–24:00, 1–20 blocks, 0.1 °C steps                                                                                                                           | call again with `previousBlocks`                                                     |
| `set_hot_water_schedule`     | `WRITE_DESTRUCTIVE` | one whole day of the hot water schedule, 00:00–24:00, 1–20 ON/OFF blocks (`hotWaterScheduleControl.ts`); forgets the hot water state too                                                    | call again with `previousBlocks`                                                     |
| `set_away_temperature`       | `WRITE`             | away settings PUT `{mode, awayTemperatureCelsius, preheatingLevel}`; 5–25 °C, 0.1 °C steps, or OFF                                                                                          | call again with `previous`                                                           |
| `set_temperature_offset`     | `WRITE`             | device PATCH `{temperatureOffset}`; −9.9 to 9.9 °C, 0.1 °C steps; valves and sensors only                                                                                                   | call again with `previous.offsetCelsius`                                             |
| `set_manual_control_default` | `WRITE`             | room PATCH `{deviceManualControlTermination: {type, durationInSeconds?}}`; next_schedule_change, timer 5–1440 min, or until_resumed                                                         | call again with `previous`                                                           |
| `identify_device`            | `WRITE`             | device `POST .../identify` on hops; on 404/405 the app GraphQL `identifyDevice` mutation once (`via` says which)                                                                            | nothing to undo: the device just flashes                                             |
| `set_child_lock`             | `WRITE`             | device PATCH `{childLockEnabled}`; valves only                                                                                                                                              | call again with `previous.childLock`                                                 |
| `set_holiday_mode`           | `WRITE_DESTRUCTIVE` | holidayMode PATCH `{enabled}`, plus `startDate`/`endDate` (UTC) when dates change; then reads it back                                                                                       | call again with `previous`                                                           |
| `set_presence`               | `WRITE`             | presenceLock PUT HOME/AWAY, or DELETE for auto (needs Auto-Assist)                                                                                                                          | set the `previous` mode/presence                                                     |
| `set_hot_water`              | `WRITE`             | boost (60 min), stop_boost (= resumeSchedule), setpoint (manualControl), resume_schedule                                                                                                    | the `undo` hint in the answer                                                        |
| `add_energy_tariff`          | `WRITE_ADD`         | tariffs POST `{unit, startDate, endDate?, tariffInCents}`; m3 or kWh, price 0–1000 minor units, 2 decimals; 1 call                                                                          | `delete_energy_tariff` with the new `tariffId`                                       |
| `delete_energy_tariff`       | `WRITE_DESTRUCTIVE` | tariffs DELETE `{tariffId}` after finding it in the tariffs list (0–2 reads)                                                                                                                | `add_energy_tariff` with `previous`                                                  |
| `add_meter_reading`          | `WRITE_ADD`         | meterReadings POST `{date, reading}`; date defaults to today in the home, never future; 1 call                                                                                              | `delete_meter_reading` with the new `readingId`                                      |
| `delete_meter_reading`       | `WRITE_DESTRUCTIVE` | meterReadings DELETE `{readingId}` after finding it in the readings list (0–2 reads)                                                                                                        | `add_meter_reading` with `previous`                                                  |
| `set_flow_temperature`       | `WRITE`             | flowTemperatureOptimization PATCH with only what was given: `{maxFlowTemperature}` and/or `{autoAdaptation: {enabled}}`; refused without a write when unavailable or outside tado's min/max | call again with `previous`                                                           |

Energy IQ writes have no schedule to end at: an added tariff or reading stays until deleted. The
deletes look the id up in the cached list first (an unknown id is refused without a DELETE; when
the cached list lacks it, the list is read once more in case it was added in the app). A 400 or
422, or a 2xx answer with a `message` and no `id`, is reported as refused with nothing saved.

Audit `details` hold counts and flags only (`tadoCalls`, `allRooms`, `off`, `until`, `action`,
`verified`, `available`, `incompleteRooms`, `changedCap`, `changedAutoAdaptation`, `features`), never ids, temperatures, presence, prices or meter readings.

## Adding a tool

Use the `add-mcp-tool` skill (`.claude/skills/add-mcp-tool/SKILL.md`). Update this file, the
README tables and, for a new endpoint, [tado-api.md](tado-api.md).
