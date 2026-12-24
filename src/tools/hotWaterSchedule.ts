import { z } from 'zod';
import { id, parse } from '../tado/api.js';
import { isTadoError } from '../tado/errors.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolContext } from '../mcp/context.js';
import type { ToolModule } from './types.js';

const text = z.string().max(32);

/**
 * hops `programmer/domesticHotWater/schedule`: a flat list of ON/OFF blocks, no temperature.
 * Shape from a recorded answer (banter240/tado_hijack docs/tadox_api_collection.json).
 */
const HotWaterScheduleResponse = z.object({
  schedule: z
    .array(z.object({ dayType: text, start: text, end: text, power: text.nullish() }))
    .max(500),
});
type HotWaterSchedule = z.infer<typeof HotWaterScheduleResponse>;

/** null: the home has no hot water controlled by tado (hops answers 404). */
type Loaded = HotWaterSchedule | null;

export const hotWaterScheduleKey = (homeId: number) => `dhwSchedule:${homeId}`;

/** The weekly hot water schedule, cached; set_hot_water_schedule reads it too and forgets it. */
export function loadHotWaterSchedule(context: ToolContext, homeId: number, maxAgeMs?: number) {
  return cached<Loaded>(
    context,
    'schedule',
    hotWaterScheduleKey(homeId),
    async () => {
      try {
        return parse(
          HotWaterScheduleResponse,
          await context.tado.get(
            'hops',
            `homes/${id(homeId)}/programmer/domesticHotWater/schedule`,
          ),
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

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/** "HH:MM" (up to "24:00") as minutes since midnight, or null when tado sends something else. */
export function minutes(time: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (match === null) return null;
  const total = Number(match[1]) * 60 + Number(match[2]);
  return total <= 24 * 60 ? total : null;
}

interface Block {
  start: string;
  end: string;
  power: string;
}

/**
 * One day's blocks, sorted, with neighbouring blocks of the same power merged: tado keeps the
 * blocks it was given, so 05:00-10:00 ON and 10:00-12:00 ON are one heating period.
 */
export function summariseDay(raw: Block[]) {
  const blocks: Block[] = [];
  for (const block of [...raw].sort((a, b) => a.start.localeCompare(b.start))) {
    const last = blocks.at(-1);
    if (last !== undefined && last.power === block.power && last.end === block.start) {
      last.end = block.end;
    } else {
      blocks.push({ ...block });
    }
  }
  const on = blocks.filter((block) => block.power === 'ON');
  const onMinutes = on.reduce((sum, block) => {
    const start = minutes(block.start);
    const end = minutes(block.end);
    return start === null || end === null || end < start ? sum : sum + end - start;
  }, 0);
  return {
    blocks,
    onPeriods: on.map(({ start, end }) => ({ start, end })),
    timesOn: on.length,
    onMinutes,
  };
}

/** The hot water's weekly ON/OFF schedule. */
export const hotWaterScheduleTools: ToolModule = {
  name: 'hotWaterSchedule',
  register(server, context) {
    server.registerTool(
      'get_hot_water_schedule',
      {
        title: 'Get hot water schedule',
        description:
          "The hot water's weekly schedule: for each day, the ON/OFF time blocks (HH:MM, end up " +
          'to 24:00, in the home time zone), the periods it is on, how many times it comes on ' +
          'and for how many minutes, plus weekly totals. This is the plan, not a record of ' +
          'when the water actually heated (tado X offers no hot water history); boosts and ' +
          'manual changes are not included, see get_hot_water_state. For room heating ' +
          'schedules use get_schedule. Cached for hours; costs at most one tado call.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_hot_water_schedule', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadHotWaterSchedule(context, home.id);
          const details = { tadoCalls: result.fromCache ? 0 : 1, stale: result.stale };
          if (result.value === null) {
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
          const byDay = new Map<string, Block[]>();
          for (const block of result.value.schedule) {
            const blocks = byDay.get(block.dayType) ?? [];
            blocks.push({ start: block.start, end: block.end, power: block.power ?? 'UNKNOWN' });
            byDay.set(block.dayType, blocks);
          }
          const order = (day: string) => {
            const index = DAYS.indexOf(day);
            return index === -1 ? DAYS.length : index;
          };
          const days = [...byDay.entries()]
            .sort(([a], [b]) => order(a) - order(b))
            .map(([day, blocks]) => ({ day, ...summariseDay(blocks) }));
          const week = {
            timesOn: days.reduce((sum, day) => sum + day.timesOn, 0),
            onHours: Math.round(days.reduce((sum, day) => sum + day.onMinutes, 0) / 6) / 10,
          };
          return jsonResult(
            {
              homeId: home.id,
              available: true,
              timeZone: home.timeZone,
              days,
              week,
              ...freshness(result),
            },
            { ...details, available: true, blocks: result.value.schedule.length },
          );
        }),
    );
  },
};
