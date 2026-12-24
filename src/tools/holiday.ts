import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, parse } from '../tado/api.js';
import type { Cached } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import type { Home } from '../tado/session.js';
import { localDateTime, localInstant } from './dates.js';
import { errorResult, jsonResult, READ_ONLY, runTool, WRITE_DESTRUCTIVE } from './result.js';
import { cached, forget, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';

/** set_holiday_mode re-reads a setting cached longer ago than this, so its undo is current. */
const UNDO_MAX_AGE_MS = 5 * 60_000;
/** tado only takes holiday boundaries on the hour or half hour. */
const HALF_HOUR_MS = 30 * 60_000;
/** A holiday longer than this is almost certainly a typo in the year. */
const MAX_HOLIDAY_DAYS = 366;
const DAY_MS = 24 * 60 * 60_000;

/**
 * hops `settings/holidayMode` (needs Auto-Assist). Only rleatherb/ha-tado-x-enhanced documents
 * it: `{enabled, active, startDate, endDate, roomSettings, hotWaterSettings}`, or `{}` when no
 * holiday was ever set. The room and hot water settings are passed through as tado sends them.
 */
const HolidayResponse = z.object({
  enabled: z.boolean().nullish(),
  active: z.boolean().nullish().catch(null),
  startDate: z.string().max(64).nullish().catch(null),
  endDate: z.string().max(64).nullish().catch(null),
  roomSettings: z.unknown().optional(),
  hotWaterSettings: z.unknown().optional(),
});
type Holiday = z.infer<typeof HolidayResponse>;

const holidayKey = (homeId: number) => `holiday:${homeId}`;
const holidayPath = (homeId: number) => `homes/${id(homeId)}/settings/holidayMode`;

function loadHoliday(
  context: ToolContext,
  homeId: number,
  maxAgeMs?: number,
): Promise<Cached<Holiday>> {
  return cached(
    context,
    'holidayMode',
    holidayKey(homeId),
    async () => {
      try {
        return parse(HolidayResponse, await context.tado.get('hops', holidayPath(homeId)));
      } catch (error) {
        // tado answers 404 for a home without holiday mode (no Auto-Assist).
        if (isTadoError(error, 'not_found')) throw new TadoError('forbidden', 'No holiday mode');
        throw error;
      }
    },
    maxAgeMs,
  );
}

/** An ISO time from tado as ms since epoch, or undefined when missing or unreadable. */
function instant(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

type Status = 'off' | 'scheduled' | 'active' | 'ended' | 'unknown';

/** Where the holiday stands now. tado's own `active` can lag a boundary, so dates decide. */
function status(holiday: Holiday, now: number): Status {
  if (holiday.enabled !== true) return 'off';
  const start = instant(holiday.startDate);
  const end = instant(holiday.endDate);
  if (start === undefined || end === undefined || end <= start) return 'unknown';
  if (now < start) return 'scheduled';
  if (now >= end) return 'ended';
  return 'active';
}

/** The setting in our terms: local wall-clock times in the home's time zone. */
function shape(holiday: Holiday, home: Home, now: number) {
  const start = instant(holiday.startDate);
  const end = instant(holiday.endDate);
  return {
    enabled: holiday.enabled === true,
    status: status(holiday, now),
    start: start === undefined ? null : localDateTime(start, home.timeZone),
    end: end === undefined ? null : localDateTime(end, home.timeZone),
    timeZone: home.timeZone,
  };
}

function undoHint(previous: {
  enabled: boolean;
  status: Status;
  start: string | null;
  end: string | null;
}) {
  // A holiday that has ended (or has unreadable dates) can't be booked again as it was, and
  // tado treats it as off, so turning holiday mode off with the old dates restores the same state.
  if (previous.enabled && (previous.status === 'ended' || previous.status === 'unknown')) {
    return previous.start !== null && previous.end !== null
      ? `It was enabled but not running (${previous.status}); call set_holiday_mode with ` +
          `enabled false, start ${previous.start} and end ${previous.end} for the same effect.`
      : 'It was enabled but not running; call set_holiday_mode with enabled false for the same ' +
          'effect.';
  }
  return previous.start !== null && previous.end !== null
    ? `Call set_holiday_mode with enabled ${previous.enabled}, start ${previous.start} and ` +
        `end ${previous.end} to put it back.`
    : `Call set_holiday_mode with enabled ${previous.enabled} to put it back.`;
}

const DATE_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::00)?(Z|[+-]\d{2}:\d{2})?$/;

const dateTimeInput = (which: string) =>
  z
    .string()
    .max(32)
    .regex(DATE_TIME, 'Use YYYY-MM-DDTHH:MM, on the hour or half hour.')
    .optional()
    .describe(
      `When the holiday ${which}, as YYYY-MM-DDTHH:MM in the home's local time (or with Z or ` +
        'an offset such as +01:00). Must be on the hour or half hour.',
    );

/** A date-time input as an instant, checked to be real and on a half-hour boundary. */
function readDateTime(value: string, field: string, home: Home): number {
  const match = DATE_TIME.exec(value);
  const wall = match?.[1];
  if (wall === undefined) throw new TadoError('invalid', `${field}: use YYYY-MM-DDTHH:MM.`);
  const zone = match?.[2];
  // Check the wall time is real (no hour 25 or month 13) before converting it: an impossible
  // date would otherwise throw deep inside the time-zone maths.
  const check = Date.parse(`${wall}:00Z`);
  if (Number.isNaN(check) || new Date(check).toISOString().slice(0, 16) !== wall) {
    throw new TadoError('invalid', `${field}: ${value} is not a valid date and time.`);
  }
  const ms =
    zone === undefined ? localInstant(wall, home.timeZone) : Date.parse(`${wall}:00${zone}`);
  if (Number.isNaN(ms)) {
    throw new TadoError('invalid', `${field}: ${value} is not a valid date and time.`);
  }
  if (ms % HALF_HOUR_MS !== 0) {
    throw new TadoError('invalid', `${field}: tado only takes times on the hour or half hour.`);
  }
  return ms;
}

/**
 * A holiday that starts or ends now moves every room and the hot water onto (or off) holiday
 * settings, and the home's presence with them, so their cached state is out of date too.
 */
function forgetHolidayEffects(context: ToolContext, homeId: number): void {
  forget(
    context,
    ['holidayMode', holidayKey(homeId)],
    ['roomState', `rooms:${homeId}`],
    ['hotWater', `dhw:${homeId}`],
    ['presence', `state:${homeId}`],
  );
}

/** tado's own form of an instant: UTC, whole seconds. */
const toTado = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** Holiday mode: the whole home on away settings between two dates. */
export const holidayTools: ToolModule = {
  name: 'holiday',
  register(server, context) {
    server.registerTool(
      'get_holiday_mode',
      {
        title: 'Get holiday mode',
        description:
          "The home's holiday mode: whether it is enabled, its start and end (local to the home), " +
          'and status: off, scheduled (starts later), active (now), ended (enabled but past its ' +
          'end) or unknown. While active, tado runs every room and the hot water on holiday ' +
          'settings (roomSettings, hotWaterSettings, as tado sends them). Needs a tado ' +
          'subscription (Auto-Assist). Costs at most one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_holiday_mode', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadHoliday(context, home.id);
          const holiday = result.value;
          return jsonResult(
            {
              homeId: home.id,
              ...shape(holiday, home, Date.now()),
              roomSettings: holiday.roomSettings ?? null,
              hotWaterSettings: holiday.hotWaterSettings ?? null,
              ...freshness(result),
            },
            { tadoCalls: result.fromCache ? 0 : 1 },
          );
        }),
    );

    server.registerTool(
      'set_holiday_mode',
      {
        title: 'Set holiday mode',
        description:
          'Turn holiday mode on or off, or change its dates. Ask the user before calling: while ' +
          'active it puts every room and the hot water on holiday settings until the end date. ' +
          'enabled true with start and end books a holiday; with neither it re-enables the ' +
          'stored dates when they have not passed. enabled false cancels it (dates are kept ' +
          'unless given). Times are local to the home, on the hour or half hour. tado sometimes ' +
          'accepts a change without saving it, so the tool reads it back and says if it did ' +
          'not stick. After a holiday ends, tado may leave hot water off: check ' +
          'get_hot_water_state and use set_hot_water to resume its schedule. Needs a tado ' +
          'subscription (Auto-Assist). Answers the previous setting: pass it back to undo. ' +
          'Costs two tado calls, plus one to read the setting when it was not read in the last ' +
          '5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          enabled: z.boolean().describe('true to turn holiday mode on, false to cancel it.'),
          start: dateTimeInput('starts'),
          end: dateTimeInput('ends'),
        }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId, enabled, start, end }) =>
        runTool(
          context,
          'set_holiday_mode',
          async () => {
            const home = resolveHome(context, homeId);
            const startMs = start === undefined ? undefined : readDateTime(start, 'start', home);
            const endMs = end === undefined ? undefined : readDateTime(end, 'end', home);

            // The previous setting is the undo, and fills a boundary the caller left out.
            const current = await loadHoliday(context, home.id, UNDO_MAX_AGE_MS);
            let tadoCalls = current.fromCache ? 0 : 1;
            const now = Date.now();
            const previous = shape(current.value, home, now);

            const changesDates = startMs !== undefined || endMs !== undefined;
            const newStart = startMs ?? instant(current.value.startDate);
            const newEnd = endMs ?? instant(current.value.endDate);
            if (changesDates || enabled) {
              if (newStart === undefined || newEnd === undefined) {
                throw new TadoError(
                  'invalid',
                  'No holiday dates are stored yet: pass both start and end.',
                );
              }
              if (newEnd <= newStart) {
                throw new TadoError('invalid', 'end must be after start.');
              }
              if (newEnd - newStart > MAX_HOLIDAY_DAYS * DAY_MS) {
                throw new TadoError(
                  'invalid',
                  `A holiday can be at most ${MAX_HOLIDAY_DAYS} days. Check the dates.`,
                );
              }
              if (enabled && newEnd <= now) {
                throw new TadoError(
                  'invalid',
                  changesDates
                    ? 'end is in the past: pass an end after now.'
                    : 'The stored holiday has already ended: pass a new start and end.',
                );
              }
            }

            // Send only writable fields: echoing tado's GET back (with `active`) can fail quietly.
            const body: Record<string, unknown> = { enabled };
            if (changesDates && newStart !== undefined && newEnd !== undefined) {
              body.startDate = toTado(newStart);
              body.endDate = toTado(newEnd);
            }

            try {
              tadoCalls += 1;
              await context.tado.send('PATCH', 'hops', holidayPath(home.id), body);
            } catch (error) {
              if (!isTadoError(error, 'rate_limited')) forgetHolidayEffects(context, home.id);
              if (
                isTadoError(error, 'rejected') &&
                (error.status === 400 || error.status === 422)
              ) {
                throw new TadoError(
                  'invalid',
                  `tado refused this holiday (${error.status}). Check the dates are on the hour ` +
                    'or half hour and the end is in the future; nothing was changed.',
                );
              }
              throw error;
            }
            forgetHolidayEffects(context, home.id);

            // tado can answer OK without saving the change, so read it back. The read-back is
            // a GET: the write itself is never repeated.
            let after: Cached<Holiday>;
            try {
              tadoCalls += 1;
              after = await loadHoliday(context, home.id);
            } catch (error) {
              if (!isTadoError(error)) throw error;
              tadoCalls -= isTadoError(error, 'rate_limited') ? 1 : 0;
              return jsonResult(
                {
                  homeId: home.id,
                  enabled,
                  ...(body.startDate === undefined
                    ? {}
                    : {
                        start: localDateTime(newStart ?? 0, home.timeZone),
                        end: localDateTime(newEnd ?? 0, home.timeZone),
                      }),
                  verified: false,
                  warning:
                    'tado accepted the change but it could not be read back to confirm it ' +
                    'stuck. Check with get_holiday_mode later.',
                  previous: { enabled: previous.enabled, start: previous.start, end: previous.end },
                  previousAsOf: freshness(current).asOf,
                  undo: undoHint(previous),
                },
                { tadoCalls, verified: false },
              );
            }
            const saved = after.value;
            const datesStuck =
              !changesDates ||
              (instant(saved.startDate) === newStart && instant(saved.endDate) === newEnd);
            const settingsKept =
              JSON.stringify(saved.roomSettings) === JSON.stringify(current.value.roomSettings) &&
              JSON.stringify(saved.hotWaterSettings) ===
                JSON.stringify(current.value.hotWaterSettings);
            const nowState = shape(saved, home, Date.now());
            const { asOf, ...stale } = freshness(current);
            const undo = undoHint(previous);

            if ((saved.enabled === true) !== enabled || !datesStuck) {
              return errorResult(
                'tado accepted the change but did not save it: holiday mode is now ' +
                  `${nowState.enabled ? 'enabled' : 'off'}` +
                  `${nowState.start === null ? '' : ` (${nowState.start} to ${nowState.end})`}. ` +
                  'Check the tado app before trying again.',
                'upstream',
              );
            }

            return jsonResult(
              {
                homeId: home.id,
                ...nowState,
                verified: true,
                ...(settingsKept
                  ? {}
                  : {
                      warning:
                        "tado changed the holiday's room or hot water settings while saving. " +
                        'Check them with get_holiday_mode or in the tado app.',
                    }),
                previous: { enabled: previous.enabled, start: previous.start, end: previous.end },
                previousAsOf: asOf,
                ...stale,
                undo,
              },
              { tadoCalls, verified: true },
            );
          },
          { write: true },
        ),
    );
  },
};
