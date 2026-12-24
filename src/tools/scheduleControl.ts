import { z } from 'zod';
import { id } from '../tado/api.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { jsonResult, runTool, WRITE_DESTRUCTIVE } from './result.js';
import { loadSchedule, scheduleKey } from './rooms.js';
import { forget, freshness, homeIdInput, resolveHome, roomIdInput } from './shared.js';
import type { ToolModule } from './types.js';

const DAYS = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
] as const;
type Day = (typeof DAYS)[number];

const MIN_CELSIUS = 5;
const MAX_CELSIUS = 30;
const MAX_BLOCKS = 20;
/** set_schedule re-reads a cached schedule older than this before it writes. */
const UNDO_MAX_AGE_MS = 5 * 60_000;

const blockInput = z.object({
  start: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .describe('Start time, HH:MM in the home time zone. The first block starts at 00:00.'),
  end: z
    .string()
    .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/)
    .describe(
      'End time, HH:MM, or 24:00 for the end of the day. Each block ends where the next starts.',
    ),
  power: z.enum(['ON', 'OFF']).describe('ON heats to temperatureCelsius; OFF means no heating.'),
  temperatureCelsius: z
    .number()
    .min(MIN_CELSIUS)
    .max(MAX_CELSIUS)
    .optional()
    .describe('Target °C, 5 to 30 in 0.1 steps. Required when power is ON; leave out when OFF.'),
});
type Block = z.infer<typeof blockInput>;

const minutes = (time: string) => {
  const [hours = 0, mins = 0] = time.split(':').map(Number);
  return hours * 60 + mins;
};

/** Checks the day is complete and sane before any tado call. Messages are ours. */
function validate(blocks: Block[]): void {
  const invalid = (message: string) => new TadoError('invalid', message);
  let at = 0;
  for (const [index, block] of blocks.entries()) {
    const label = `Block ${index + 1} (${block.start}-${block.end})`;
    if (minutes(block.start) !== at) {
      throw invalid(
        at === 0
          ? 'The first block must start at 00:00.'
          : `${label} must start where the previous block ends; blocks are sorted with no ` +
              'gaps or overlaps.',
      );
    }
    if (minutes(block.end) <= at) throw invalid(`${label} must end after it starts.`);
    if (block.power === 'ON') {
      const celsius = block.temperatureCelsius;
      if (celsius === undefined) throw invalid(`${label} is ON, so it needs temperatureCelsius.`);
      if (Math.abs(Math.round(celsius * 10) - celsius * 10) > 1e-6) {
        throw invalid(`${label}: temperatureCelsius must be in 0.1 °C steps.`);
      }
    } else if (block.temperatureCelsius !== undefined) {
      throw invalid(`${label} is OFF, so leave out temperatureCelsius.`);
    }
    at = minutes(block.end);
  }
  if (at !== 24 * 60) throw invalid('The last block must end at 24:00.');
}

/** True if blocks would pass set_schedule's own input checks, so they work as an undo. */
function replayable(blocks: Block[]): boolean {
  if (blocks.length < 1 || blocks.length > MAX_BLOCKS) return false;
  if (!blocks.every((block) => blockInput.safeParse(block).success)) return false;
  try {
    validate(blocks);
    return true;
  } catch {
    return false;
  }
}

/** tado's day schedule body: one weekday per request, OFF blocks with a null temperature. */
function body(day: Day, blocks: Block[]) {
  return {
    dayType: day,
    daySchedule: blocks.map((block) => ({
      dayType: day,
      start: block.start,
      end: block.end,
      setting:
        block.power === 'ON'
          ? {
              power: 'ON',
              temperature: { value: Math.round((block.temperatureCelsius ?? 0) * 10) / 10 },
            }
          : { power: 'OFF', temperature: null },
    })),
  };
}

/** Editing a room's weekly heating schedule, one day at a time. */
export const scheduleControlTools: ToolModule = {
  name: 'scheduleControl',
  register(server, context) {
    server.registerTool(
      'set_schedule',
      {
        title: 'Set room schedule for a day',
        description:
          "Replace one day of one room's weekly heating schedule. Pass every block for the day, " +
          'sorted, from 00:00 to 24:00 with no gaps or overlaps (1 to 20 blocks); ON blocks need ' +
          'a target °C (5 to 30). This replaces the whole day: call get_schedule first and ' +
          'change only what the user asked for. Answers previousBlocks, the day as it was, in ' +
          'the same shape: pass them back to undo. Costs one tado call, plus one to read the ' +
          'schedule when it was not read in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          day: z.enum(DAYS).describe('The weekday to replace.'),
          blocks: z
            .array(blockInput)
            .min(1)
            .max(MAX_BLOCKS)
            .describe('The whole day, in order, from 00:00 to 24:00.'),
        }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId, roomId, day, blocks }) =>
        runTool(
          context,
          'set_schedule',
          async () => {
            const home = resolveHome(context, homeId);
            validate(blocks);
            const path = `homes/${id(home.id)}/rooms/${id(roomId)}/schedule`;

            // previousBlocks is the undo for a destructive write, so it must be current: a
            // schedule cached hours ago would miss edits made in the tado app since then.
            const current = await loadSchedule(context, home.id, roomId, UNDO_MAX_AGE_MS);
            const previousBlocks = current.value.schedule
              .filter((block) => block.dayType === day)
              .sort((a, b) => a.start.localeCompare(b.start))
              .map((block) => {
                const power = block.setting?.power === 'OFF' ? 'OFF' : 'ON';
                const celsius = block.setting?.temperature?.value;
                return {
                  start: block.start,
                  end: block.end,
                  power,
                  ...(power === 'ON' && celsius != null ? { temperatureCelsius: celsius } : {}),
                } satisfies Block;
              });
            // Never make a destructive change we can't undo: the old day must be valid input.
            if (!replayable(previousBlocks)) {
              throw new TadoError(
                'invalid',
                'The current schedule for this day has blocks this tool cannot read back ' +
                  '(missing times or temperatures), so it could not be undone. Change it in ' +
                  'the tado app instead; nothing was changed.',
              );
            }

            let refusedForQuota = false;
            try {
              await context.tado.send('POST', 'hops', path, body(day, blocks));
            } catch (error) {
              refusedForQuota = isTadoError(error, 'rate_limited');
              if (isTadoError(error, 'rejected') && error.status === 422) {
                throw new TadoError(
                  'invalid',
                  'tado refused this schedule (422). Check the times and temperatures; the ' +
                    'schedule was not changed.',
                );
              }
              throw error;
            } finally {
              // Forget even after a failure: the write may have landed. A quota refusal sent
              // nothing, and keeping the entries lets reads serve them stale.
              if (!refusedForQuota) {
                forget(
                  context,
                  ['schedule', scheduleKey(home.id, roomId)],
                  ['roomState', `rooms:${home.id}`],
                );
              }
            }

            const { asOf, ...stale } = freshness(current);
            return jsonResult(
              {
                homeId: home.id,
                roomId,
                day,
                timeZone: home.timeZone,
                blocks,
                previousBlocks,
                previousAsOf: asOf,
                ...stale,
                undo: 'Call set_schedule with the same day and previousBlocks to put it back.',
              },
              {
                blocks: blocks.length,
                previousBlocks: previousBlocks.length,
                tadoCalls: current.fromCache ? 1 : 2,
              },
            );
          },
          { write: true },
        ),
    );
  },
};
