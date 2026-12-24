import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, parse } from '../tado/api.js';
import type { Cached } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { jsonResult, READ_ONLY, runTool, WRITE } from './result.js';
import { cached, forget, freshness, homeIdInput, resolveHome, roomIdInput } from './shared.js';
import type { ToolModule } from './types.js';

const MIN_CELSIUS = 5;
const MAX_CELSIUS = 25;
/** set_away_temperature re-reads a setting cached longer ago than this, so its undo is current. */
const UNDO_MAX_AGE_MS = 5 * 60_000;

/**
 * hops `settings/away/rooms/{room}`: what a room does while everyone is away. Community clients
 * disagree on OFF (null or 0 temperature) and on whether `preheatingLevel` is always there.
 */
const AwayResponse = z.object({
  mode: z.enum(['ON', 'OFF']),
  awayTemperatureCelsius: z.number().nullish(),
  preheatingLevel: z.string().max(32).nullish(),
});
type Away = z.infer<typeof AwayResponse>;

const awayKey = (homeId: number, roomId: number) => `away:${homeId}:${roomId}`;

function loadAway(
  context: ToolContext,
  homeId: number,
  roomId: number,
  maxAgeMs?: number,
): Promise<Cached<Away>> {
  return cached(
    context,
    'awaySettings',
    awayKey(homeId, roomId),
    async () =>
      parse(
        AwayResponse,
        await context.tado.get('hops', `homes/${id(homeId)}/settings/away/rooms/${id(roomId)}`),
      ),
    maxAgeMs,
  );
}

/** The setting in our terms: a temperature only when the room heats while away. */
function shape(away: Away) {
  const heats = away.mode === 'ON';
  return {
    mode: away.mode,
    awayTemperatureCelsius: heats ? (away.awayTemperatureCelsius ?? null) : null,
    preheatingLevel: away.preheatingLevel ?? null,
  };
}

/** What each room does while nobody is home (presence AWAY). */
export const awayTools: ToolModule = {
  name: 'away',
  register(server, context) {
    server.registerTool(
      'get_away_temperature',
      {
        title: 'Get room away temperature',
        description:
          "One room's away setting: what it does while nobody is home. mode ON heats the room " +
          'to awayTemperatureCelsius (°C) while away; OFF turns its heating off while away. ' +
          'preheatingLevel is how early tado warms the room as someone heads home. Costs at most ' +
          'one tado API call per room; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput, roomId: roomIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId, roomId }) =>
        runTool(context, 'get_away_temperature', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadAway(context, home.id, roomId);
          return jsonResult(
            { homeId: home.id, roomId, ...shape(result.value), ...freshness(result) },
            { tadoCalls: result.fromCache ? 0 : 1 },
          );
        }),
    );

    server.registerTool(
      'set_away_temperature',
      {
        title: 'Set room away temperature',
        description:
          "Change one room's away setting: the temperature it is kept at while nobody is home, " +
          'or no heating while away. Ask the user before calling. It stays until changed again; ' +
          'it does not change the room now unless the home is away. The preheating level is ' +
          'kept as it is. Answers the previous setting: pass it back to undo. Costs one tado ' +
          'call, plus one to read the setting when it was not read in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          mode: z
            .enum(['ON', 'OFF'])
            .describe('ON keeps the room at temperatureCelsius while away; OFF means no heating.'),
          temperatureCelsius: z
            .number()
            .min(MIN_CELSIUS)
            .max(MAX_CELSIUS)
            .optional()
            .describe(
              `Away °C, ${MIN_CELSIUS} to ${MAX_CELSIUS}, rounded to 0.1. Required when mode is ` +
                'ON; leave out when OFF.',
            ),
        }),
        annotations: WRITE,
      },
      ({ homeId, roomId, mode, temperatureCelsius }) =>
        runTool(
          context,
          'set_away_temperature',
          async () => {
            const home = resolveHome(context, homeId);
            if (mode === 'ON' && temperatureCelsius === undefined) {
              throw new TadoError('invalid', 'mode ON needs temperatureCelsius.');
            }
            if (mode === 'OFF' && temperatureCelsius !== undefined) {
              throw new TadoError('invalid', 'mode OFF takes no temperatureCelsius; leave it out.');
            }
            const celsius =
              temperatureCelsius === undefined ? null : Math.round(temperatureCelsius * 10) / 10;

            // The previous setting is the undo, and the write must carry its preheating level.
            const current = await loadAway(context, home.id, roomId, UNDO_MAX_AGE_MS);
            const previous = shape(current.value);
            const body = {
              mode,
              awayTemperatureCelsius: celsius,
              ...(previous.preheatingLevel === null
                ? {}
                : { preheatingLevel: previous.preheatingLevel }),
            };

            let refusedForQuota = false;
            try {
              await context.tado.send(
                'PUT',
                'hops',
                `homes/${id(home.id)}/settings/away/rooms/${id(roomId)}`,
                body,
              );
            } catch (error) {
              refusedForQuota = isTadoError(error, 'rate_limited');
              if (
                isTadoError(error, 'rejected') &&
                (error.status === 400 || error.status === 422)
              ) {
                throw new TadoError(
                  'invalid',
                  mode === 'OFF'
                    ? `tado refused turning the away temperature off (${error.status}); nothing ` +
                        'was changed. Set it in the tado app instead.'
                    : `tado refused this away setting (${error.status}). Try a whole or half ` +
                        'degree; nothing was changed.',
                );
              }
              throw error;
            } finally {
              // Forget even after a failure, which may have landed; a quota refusal sent nothing.
              // While the home is away the room's target follows this setting, so its state too.
              if (!refusedForQuota) {
                forget(
                  context,
                  ['awaySettings', awayKey(home.id, roomId)],
                  ['roomState', `rooms:${home.id}`],
                );
              }
            }

            const { asOf, ...stale } = freshness(current);
            return jsonResult(
              {
                homeId: home.id,
                roomId,
                mode,
                awayTemperatureCelsius: celsius,
                preheatingLevel: previous.preheatingLevel,
                previous: {
                  mode: previous.mode,
                  awayTemperatureCelsius: previous.awayTemperatureCelsius,
                },
                previousAsOf: asOf,
                ...stale,
                undo:
                  'Call set_away_temperature with previous.mode, and previous.awayTemperatureCelsius ' +
                  'as temperatureCelsius when the mode is ON, to put it back.',
              },
              { tadoCalls: current.fromCache ? 1 : 2 },
            );
          },
          { write: true },
        ),
    );
  },
};
