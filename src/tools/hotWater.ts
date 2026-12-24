import { z } from 'zod';
import { id, parse } from '../tado/api.js';
import { isTadoError } from '../tado/errors.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';
import type { ToolContext } from '../mcp/context.js';
import type { Cached } from '../tado/cache.js';
import type { Home } from '../tado/session.js';

/** A temperature as tado sends it in different places: a number, `{value}` or `{celsius}`. */
const Temperature = z.union([
  z.number(),
  z.object({ value: z.number() }).transform((t) => t.value),
  z.object({ celsius: z.number() }).transform((t) => t.celsius),
  z.object({ temperature: z.object({ value: z.number() }) }).transform((t) => t.temperature.value),
]);

/**
 * hops `programmer/domesticHotWater/state`. Community sources disagree on the shape (state names,
 * whether the next change is a time or an object), so everything but `state` is lenient.
 */
const HotWaterStateResponse = z.object({
  state: z.string().max(32),
  nextStateChange: z
    .union([
      z.string().max(64),
      z
        .object({
          start: z.string().max(64).optional(),
          at: z.string().max(64).optional(),
          time: z.string().max(64).optional(),
          state: z.string().max(32).optional(),
        })
        .transform((next) => ({ at: next.start ?? next.at ?? next.time, state: next.state })),
    ])
    .nullish()
    .catch(undefined),
  setpoint: Temperature.nullish().catch(undefined),
  setpointConstraints: z
    .object({ min: z.number().optional(), max: z.number().optional() })
    .nullish()
    .catch(undefined),
});
export type HotWaterState = z.infer<typeof HotWaterStateResponse>;

/** null: the home has no hot water controlled by tado (hops answers 404). */
export type Loaded = HotWaterState | null;

/** Hot water: on or off, why (schedule, boost, manual), and when that changes. */
export const hotWaterTools: ToolModule = {
  name: 'hotWater',
  register(server, context) {
    server.registerTool(
      'get_hot_water_state',
      {
        title: 'Get hot water state',
        description:
          'Whether the hot water is on or off and why (following the schedule, boosted, or set ' +
          'by hand), the target temperature when tado knows it, and when the state next ' +
          'changes. Says so when tado does not control hot water in this home. Costs at most ' +
          'one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_hot_water_state', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadHotWater(context, home);
          const details = { tadoCalls: result.fromCache ? 0 : 1, stale: result.stale };
          const value = result.value;
          if (value === null) {
            return jsonResult(
              {
                homeId: home.id,
                available: false,
                note: 'tado does not control hot water in this home.',
                ...freshness(result),
              },
              { ...details, available: false },
            );
          }
          return jsonResult(
            {
              homeId: home.id,
              available: true,
              ...summarise(value),
              ...freshness(result),
            },
            { ...details, available: true },
          );
        }),
    );
  },
};

/**
 * The home's hot water state through the cache (`dhw:{homeId}`, kind hotWater); `null` when tado
 * doesn't control hot water there. Shared with the write tools, which report it as the previous
 * state.
 */
export function loadHotWater(
  context: ToolContext,
  home: Home,
  maxAgeMs?: number,
): Promise<Cached<Loaded>> {
  return cached<Loaded>(
    context,
    'hotWater',
    `dhw:${home.id}`,
    async () => {
      try {
        return parse(
          HotWaterStateResponse,
          await context.tado.get('hops', `homes/${id(home.id)}/programmer/domesticHotWater/state`),
        );
      } catch (error) {
        // Remember "no hot water" so asking again costs nothing.
        if (isTadoError(error, 'not_found')) return null;
        throw error;
      }
    },
    maxAgeMs,
  );
}

/**
 * tado sends a boost's end with nanoseconds; report it like every other time (ISO 8601, whole
 * seconds). Anything that isn't a time is passed on as it came.
 */
function isoTime(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** What a hot water state means, as the tools report it. */
export function summarise(value: HotWaterState): Record<string, unknown> {
  const next = value.nextStateChange;
  const nextChange =
    typeof next === 'string'
      ? { at: isoTime(next) }
      : next?.at === undefined
        ? null
        : { at: isoTime(next.at), ...(next.state === undefined ? {} : { state: next.state }) };
  return {
    ...describe(value.state),
    tadoState: value.state,
    setpointCelsius: value.setpoint ?? null,
    ...(value.setpointConstraints?.min === undefined && value.setpointConstraints?.max === undefined
      ? {}
      : {
          setpointRangeCelsius: {
            min: value.setpointConstraints.min ?? null,
            max: value.setpointConstraints.max ?? null,
          },
        }),
    nextChange,
  };
}

/**
 * tado's state names, read as on/off and a reason. Sources list SCHEDULE_ON, SCHEDULE_OFF,
 * BOOST_ON, BOOST_OFF, MANUAL_ON, BOOST, OFF and NONE; anything else is reported as unknown.
 */
export function describe(state: string): { on: boolean | null; mode: string } {
  const upper = state.toUpperCase();
  const mode = upper.startsWith('SCHEDULE')
    ? 'schedule'
    : upper.startsWith('BOOST')
      ? 'boost'
      : upper.startsWith('MANUAL')
        ? 'manual'
        : upper === 'OFF' || upper === 'NONE'
          ? 'off'
          : 'unknown';
  const on =
    upper === 'BOOST' || upper.endsWith('_ON')
      ? true
      : upper.endsWith('_OFF') || upper === 'OFF' || upper === 'NONE'
        ? false
        : null;
  return { on, mode };
}
