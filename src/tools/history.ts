import { z } from 'zod';
import { id } from '../tado/api.js';
import { TadoError } from '../tado/errors.js';
import {
  addDays,
  checkDate,
  dateInput,
  daysBetween,
  localTime,
  reportKind,
  startOfDay,
  todayIn,
} from './dates.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome, roomIdInput } from './shared.js';
import type { ToolModule } from './types.js';

/** Upper bounds on what we accept from tado, so a strange answer can't blow up a result. */
const MAX_POINTS = 2000;
const MAX_INTERVALS = 1000;
/** Upper bounds on what we return. */
const MAX_LISTED = 48;
const MAX_RANGE_DAYS = 31;

const instant = z.string().max(40);
const interval = <T extends z.ZodType>(value: T) => z.object({ from: instant, to: instant, value });
const intervals = <T extends z.ZodType>(value: T) =>
  z.object({ dataIntervals: z.array(interval(value)).max(MAX_INTERVALS).default([]) }).optional();

/** tado reports temperatures as `{celsius}`; tado X answers elsewhere use `{value}`. Accept both. */
const temperature = z
  .object({ celsius: z.number().optional(), value: z.number().optional() })
  .nullish()
  .transform((t) => t?.celsius ?? t?.value ?? null);

const setting = z
  .object({ power: z.string().max(20).optional(), temperature })
  .nullish()
  .transform((s) => ({ power: s?.power ?? null, celsius: s?.temperature ?? null }));

/** my.tado.com `zones/{room}/dayReport`, reduced to what the tool reports. */
const DayReport = z.object({
  interval: z.object({ from: instant, to: instant }),
  measuredData: z
    .object({
      measuringDeviceConnected: intervals(z.boolean()),
      insideTemperature: z
        .object({
          dataPoints: z
            .array(z.object({ timestamp: instant, value: temperature }))
            .max(MAX_POINTS)
            .default([]),
        })
        .optional(),
      humidity: z
        .object({
          dataPoints: z
            .array(z.object({ timestamp: instant, value: z.number().nullable() }))
            .max(MAX_POINTS)
            .default([]),
        })
        .optional(),
    })
    .optional(),
  stripes: intervals(
    z
      .object({ stripeType: z.string().max(60) })
      .loose()
      .nullish(),
  ),
  settings: intervals(setting),
  callForHeat: intervals(z.string().max(20).nullable()),
});
type DayReport = z.infer<typeof DayReport>;

/** minder `runningTimes`: heating running time per day, whole home and per room. */
const RunningTimes = z.object({
  runningTimes: z
    .array(
      z.object({
        startTime: z.string().max(40),
        endTime: z.string().max(40).optional(),
        runningTimeInSeconds: z.number().nonnegative(),
        zones: z
          .array(z.object({ id: z.number().int(), runningTimeInSeconds: z.number().nonnegative() }))
          .max(200)
          .default([]),
      }),
    )
    .max(400),
  summary: z
    .object({
      totalRunningTimeInSeconds: z.number().nonnegative().optional(),
      meanInSecondsPerDay: z.number().nonnegative().optional(),
    })
    .optional(),
  lastUpdated: z.string().max(40).optional(),
});
type RunningTimes = z.infer<typeof RunningTimes>;

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new TadoError('upstream', 'Unexpected answer from tado');
  return parsed.data;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const minutes = (ms: number) => Math.round(ms / 60_000);

interface Span {
  from: number;
  to: number;
}

/** An interval clamped to the report's day, or undefined if it falls outside or is unparseable. */
function clamp(raw: { from: string; to: string }, day: Span): Span | undefined {
  const from = Math.max(Date.parse(raw.from), day.from);
  const to = Math.min(Date.parse(raw.to), day.to);
  return Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to } : undefined;
}

/**
 * tado ends a day's blocks at 23:59 and starts the next day's at 23:59. Listed setpoints and
 * events skip a block that starts in the day's last minute; it shows as 24:00 anyway.
 */
const inLastMinute = (span: Span, day: Span) => span.from >= day.to - 60_000;

function stats(values: number[]) {
  if (values.length === 0) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    min: Math.min(...values),
    max: Math.max(...values),
    average: sum / values.length,
  };
}

/** Readings averaged per local hour, so a day is at most ~25 points whatever tado's resolution. */
function hourly(
  points: { at: number; value: number }[],
  timeZone: string,
  round: (n: number) => number,
) {
  // Key by local hour and UTC offset, so the hour repeated when the clocks go back shows twice
  // instead of two real hours being averaged together.
  const buckets = new Map<string, { hour: string; values: number[] }>();
  for (const point of points) {
    const local = localTime(point.at, timeZone);
    const localMinutes = Number(local.slice(0, 2)) * 60 + Number(local.slice(3, 5));
    const utcMinutes = Math.floor((point.at % 86_400_000) / 60_000);
    const offset = (((localMinutes - utcMinutes) % 1440) + 1440) % 1440;
    const hour = `${local.slice(0, 2)}:00`;
    const key = `${hour}|${offset}`;
    const bucket = buckets.get(key) ?? { hour, values: [] };
    bucket.values.push(point.value);
    buckets.set(key, bucket);
  }
  return [...buckets.values()].map(({ hour, values }) => ({
    hour,
    average: round(values.reduce((total, value) => total + value, 0) / values.length),
  }));
}

function series(
  raw: { timestamp: string; value: number | null }[] | undefined,
  day: Span,
  scale: (n: number) => number,
) {
  const points: { at: number; value: number }[] = [];
  for (const point of raw ?? []) {
    const at = Date.parse(point.timestamp);
    if (point.value === null || !Number.isFinite(at) || at < day.from || at >= day.to) continue;
    points.push({ at, value: scale(point.value) });
  }
  return points;
}

/** Summarises one room's day: hourly temperature and humidity, heating, setpoints and events. */
export function summariseDay(report: DayReport, date: string, timeZone: string) {
  // tado's report window starts before local midnight (around 23:45 the day before), so trim
  // everything to the requested local day: times then never wrap and hours stay in order.
  const day = { from: startOfDay(date, timeZone), to: startOfDay(addDays(date, 1), timeZone) };
  const time = (at: number) => localTime(at, timeZone);
  // tado ends a day at 23:59:59.999; report that, or anything else in the last minute, as 24:00.
  const end = (at: number) => (at >= day.to - 60_000 ? '24:00' : localTime(at, timeZone));
  const truncated = { value: false };
  const capped = <T>(items: T[]) => {
    if (items.length > MAX_LISTED) truncated.value = true;
    return items.slice(0, MAX_LISTED);
  };

  const temps = series(
    report.measuredData?.insideTemperature?.dataPoints.map((p) => ({
      timestamp: p.timestamp,
      value: p.value,
    })),
    day,
    (n) => n,
  );
  const humid = series(report.measuredData?.humidity?.dataPoints, day, (n) =>
    // tado sends humidity as a fraction (0..1); accept percent too in case that changes.
    n <= 1 ? n * 100 : n,
  );
  const tempStats = stats(temps.map((p) => p.value));
  const humidStats = stats(humid.map((p) => p.value));

  // Heating: callForHeat intervals other than NONE, merged when adjacent with the same level.
  const heating: { from: number; to: number; level: string }[] = [];
  const byLevel: Record<string, number> = {};
  for (const raw of report.callForHeat?.dataIntervals ?? []) {
    const level = raw.value ?? 'NONE';
    const span = clamp(raw, day);
    if (span === undefined || level === 'NONE') continue;
    byLevel[level] = (byLevel[level] ?? 0) + (span.to - span.from);
    const last = heating.at(-1);
    if (last !== undefined && last.level === level && last.to >= span.from) last.to = span.to;
    else heating.push({ ...span, level });
  }
  const heatingMs = Object.values(byLevel).reduce((total, ms) => total + ms, 0);

  // Setpoints: what the room was set to, merged when consecutive settings are the same.
  const setpoints: { from: number; to: number; power: string | null; celsius: number | null }[] =
    [];
  for (const raw of report.settings?.dataIntervals ?? []) {
    const span = clamp(raw, day);
    if (span === undefined || inLastMinute(span, day)) continue;
    const last = setpoints.at(-1);
    if (
      last !== undefined &&
      last.power === raw.value.power &&
      last.celsius === raw.value.celsius &&
      last.to >= span.from
    ) {
      last.to = span.to;
    } else {
      setpoints.push({ ...span, ...raw.value });
    }
  }

  // Events: anything but plain HOME (away, manual control, open window, sensor offline).
  const events: { from: number; to: number; type: string }[] = [];
  for (const raw of report.stripes?.dataIntervals ?? []) {
    const type = raw.value?.stripeType;
    const span = clamp(raw, day);
    if (span === undefined || type === undefined || type === 'HOME' || inLastMinute(span, day)) {
      continue;
    }
    events.push({ ...span, type });
  }
  let disconnectedMs = 0;
  for (const raw of report.measuredData?.measuringDeviceConnected?.dataIntervals ?? []) {
    const span = clamp(raw, day);
    if (span !== undefined && !raw.value) disconnectedMs += span.to - span.from;
  }

  const summary = {
    temperature:
      tempStats === null
        ? null
        : {
            unit: 'celsius',
            min: round1(tempStats.min),
            max: round1(tempStats.max),
            average: round1(tempStats.average),
            hourly: hourly(temps, timeZone, round1),
          },
    humidity:
      humidStats === null
        ? null
        : {
            unit: 'percent',
            min: Math.round(humidStats.min),
            max: Math.round(humidStats.max),
            average: Math.round(humidStats.average),
            hourly: hourly(humid, timeZone, Math.round),
          },
    heating: {
      minutes: minutes(heatingMs),
      minutesByLevel: Object.fromEntries(
        Object.entries(byLevel).map(([level, ms]) => [level, minutes(ms)]),
      ),
      periods: capped(heating).map((h) => ({ from: time(h.from), to: end(h.to), level: h.level })),
    },
    setpoints: capped(setpoints).map((s) => ({
      from: time(s.from),
      to: end(s.to),
      power: s.power,
      celsius: s.celsius,
    })),
    events: capped(events).map((e) => ({ from: time(e.from), to: end(e.to), type: e.type })),
    sensorOfflineMinutes: minutes(disconnectedMs),
    ...(truncated.value ? { truncated: true } : {}),
  };
  return { summary, counts: { points: temps.length + humid.length, periods: heating.length } };
}

/** Running times as minutes per day, optionally for one room only. */
export function summariseRunningTimes(answer: RunningTimes, roomId: number | undefined) {
  if (
    roomId !== undefined &&
    answer.runningTimes.length > 0 &&
    !answer.runningTimes.some((entry) => entry.zones.some((zone) => zone.id === roomId))
  ) {
    throw new TadoError('not_found', 'No such room');
  }
  const days = answer.runningTimes.map((entry) => {
    const rooms = entry.zones
      .filter((zone) => roomId === undefined || zone.id === roomId)
      .map((zone) => ({ roomId: zone.id, minutes: Math.round(zone.runningTimeInSeconds / 60) }));
    return {
      date: entry.startTime.slice(0, 10),
      ...(roomId === undefined
        ? { minutes: Math.round(entry.runningTimeInSeconds / 60), rooms }
        : { minutes: rooms[0]?.minutes ?? 0 }),
    };
  });
  const total = days.reduce((sum, day) => sum + day.minutes, 0);
  return {
    days,
    totalMinutes: total,
    averageMinutesPerDay: days.length === 0 ? 0 : Math.round(total / days.length),
    ...(answer.lastUpdated === undefined ? {} : { tadoUpdatedAt: answer.lastUpdated }),
  };
}

/** Past readings for one room, and heating running times: both from tado's daily reports. */
export const historyTools: ToolModule = {
  name: 'history',
  register(server, context) {
    server.registerTool(
      'get_room_history',
      {
        title: 'Get room history for a day',
        description:
          "One room's day: temperature and humidity (min, max, average and hourly averages), " +
          'when and how hard it called for heat, its setpoints, and events such as away, manual ' +
          'control or open window. Times are local to the home. Costs 1 tado API call per room ' +
          'and day (past days are cached for a month). Call it for one room at a time; for ' +
          'heating time across every room use get_heating_time.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          date: dateInput(
            "The day, YYYY-MM-DD in the home's time zone. Defaults to today. Not in the future.",
          ).optional(),
        }),
        annotations: READ_ONLY,
      },
      ({ homeId, roomId, date }) =>
        runTool(context, 'get_room_history', async () => {
          const home = resolveHome(context, homeId);
          const today = todayIn(home.timeZone);
          const day = date ?? today;
          checkDate(day, today);
          const path = `homes/${id(home.id)}/zones/${id(roomId)}/dayReport?date=${day}`;
          const result = await cached(
            context,
            reportKind(day, today),
            `dayReport:${home.id}:${roomId}:${day}`,
            async () => parse(DayReport, await context.tado.get('my', path)),
          );
          const { summary, counts } = summariseDay(result.value, day, home.timeZone);
          return jsonResult(
            {
              homeId: home.id,
              roomId,
              date: day,
              timeZone: home.timeZone,
              ...(day === today ? { partialDay: true } : {}),
              ...summary,
              ...freshness(result),
            },
            { ...counts, tadoCalls: result.fromCache ? 0 : 1 },
          );
        }),
    );

    server.registerTool(
      'get_heating_time',
      {
        title: 'Get heating running time',
        description:
          'How many minutes the heating ran each day, for the whole home and for each room ' +
          '(roomId as in list_rooms), over a range of up to 31 days. Pass roomId for one room ' +
          'only. Costs 1 tado API call for the whole range, however many rooms.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput.optional(),
          from: dateInput(
            "First day, YYYY-MM-DD in the home's time zone. Defaults to `to` (or today).",
          ).optional(),
          to: dateInput(
            "Last day, YYYY-MM-DD in the home's time zone. Defaults to today.",
          ).optional(),
        }),
        annotations: READ_ONLY,
      },
      ({ homeId, roomId, from, to }) =>
        runTool(context, 'get_heating_time', async () => {
          const home = resolveHome(context, homeId);
          const today = todayIn(home.timeZone);
          const last = to ?? today;
          const first = from ?? last;
          checkDate(first, today);
          checkDate(last, today);
          const span = daysBetween(first, last);
          if (span < 0) throw new TadoError('invalid', '`from` must not be after `to`.');
          if (span >= MAX_RANGE_DAYS) {
            throw new TadoError(
              'invalid',
              `Ask for at most ${MAX_RANGE_DAYS} days at a time (from ${first} to at most ` +
                `${addDays(first, MAX_RANGE_DAYS - 1)}).`,
            );
          }
          const path = `homes/${id(home.id)}/runningTimes?from=${first}&to=${last}`;
          const kind =
            reportKind(last, today) === 'dayReportPast' ? 'dayReportPast' : 'heatingTime';
          const result = await cached(
            context,
            kind,
            `runningTimes:${home.id}:${first}:${last}`,
            async () => parse(RunningTimes, await context.tado.get('minder', path)),
          );
          const summary = summariseRunningTimes(result.value, roomId);
          return jsonResult(
            {
              homeId: home.id,
              ...(roomId === undefined ? {} : { roomId }),
              from: first,
              to: last,
              timeZone: home.timeZone,
              ...summary,
              ...freshness(result),
            },
            { days: summary.days.length, tadoCalls: result.fromCache ? 0 : 1 },
          );
        }),
    );
  },
};
