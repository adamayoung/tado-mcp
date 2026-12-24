import { z } from 'zod';
import { id } from '../tado/api.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { hotWaterScheduleKey, loadHotWaterSchedule, minutes } from './hotWaterSchedule.js';
import { jsonResult, runTool, WRITE_DESTRUCTIVE } from './result.js';
import { forget, freshness, homeIdInput, resolveHome } from './shared.js';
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

const MAX_BLOCKS = 20;
/** set_hot_water_schedule re-reads a cached schedule older than this before it writes. */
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
  power: z.enum(['ON', 'OFF']).describe('ON heats the hot water; OFF leaves it off.'),
});
type Block = z.infer<typeof blockInput>;

/** Checks the day is complete and sane before any tado call. Messages are ours. */
function validate(blocks: Block[]): void {
  const invalid = (message: string) => new TadoError('invalid', message);
  let at = 0;
  for (const [index, block] of blocks.entries()) {
    const label = `Block ${index + 1} (${block.start}-${block.end})`;
    const start = minutes(block.start);
    const end = minutes(block.end);
    if (start !== at) {
      throw invalid(
        at === 0
          ? 'The first block must start at 00:00.'
          : `${label} must start where the previous block ends; blocks are sorted with no ` +
              'gaps or overlaps.',
      );
    }
    if (end === null || end <= at) throw invalid(`${label} must end after it starts.`);
    at = end;
  }
  if (at !== 24 * 60) throw invalid('The last block must end at 24:00.');
}

/** True if blocks would pass this tool's own input checks, so they work as an undo. */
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

/** tado's hot water day body: one weekday per PUT, blocks without a dayType. */
function body(day: Day, blocks: Block[]) {
  return {
    dayType: day,
    daySchedule: blocks.map(({ start, end, power }) => ({ start, end, power })),
  };
}

/** Editing the hot water's weekly ON/OFF schedule, one day at a time. */
export const hotWaterScheduleControlTools: ToolModule = {
  name: 'hotWaterScheduleControl',
  register(server, context) {
    server.registerTool(
      'set_hot_water_schedule',
      {
        title: 'Set hot water schedule for a day',
        description:
          "Replace one day of the hot water's weekly ON/OFF schedule. Ask the user before " +
          'calling. Pass every block for the day, sorted, from 00:00 to 24:00 with no gaps or ' +
          'overlaps (1 to 20 blocks), each ON or OFF. This replaces the whole day: call ' +
          'get_hot_water_schedule first and change only what the user asked for. Answers ' +
          'previousBlocks, the day as it was, in the same shape: pass them back to undo. For ' +
          'a one-off change use set_hot_water instead. Costs one tado call, plus one to read ' +
          'the schedule when it was not read in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          day: z.enum(DAYS).describe('The weekday to replace.'),
          blocks: z
            .array(blockInput)
            .min(1)
            .max(MAX_BLOCKS)
            .describe('The whole day, in order, from 00:00 to 24:00.'),
        }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId, day, blocks }) =>
        runTool(
          context,
          'set_hot_water_schedule',
          async () => {
            const home = resolveHome(context, homeId);
            validate(blocks);

            // previousBlocks is the undo for a destructive write, so it must be current.
            const current = await loadHotWaterSchedule(context, home.id, UNDO_MAX_AGE_MS);
            if (current.value === null) {
              return jsonResult(
                {
                  homeId: home.id,
                  done: false,
                  available: false,
                  note: 'tado does not control hot water in this home, so nothing was changed.',
                },
                { tadoCalls: current.fromCache ? 0 : 1, available: false },
              );
            }
            // Kept as tado stores them (not merged), so an undo puts back exactly the same day.
            const previousBlocks = current.value.schedule
              .filter((block) => block.dayType === day)
              .sort((a, b) => a.start.localeCompare(b.start))
              .map((block) => ({ start: block.start, end: block.end, power: block.power }));
            // Never make a destructive change we can't undo: the old day must be valid input.
            if (!replayable(previousBlocks as Block[])) {
              throw new TadoError(
                'invalid',
                'The current hot water schedule for this day has blocks this tool cannot read ' +
                  'back, so it could not be undone. Change it in the tado app instead; nothing ' +
                  'was changed.',
              );
            }

            let refusedForQuota = false;
            try {
              await context.tado.send(
                'PUT',
                'hops',
                `homes/${id(home.id)}/programmer/domesticHotWater/schedule`,
                body(day, blocks),
              );
            } catch (error) {
              refusedForQuota = isTadoError(error, 'rate_limited');
              if (
                isTadoError(error, 'rejected') &&
                (error.status === 400 || error.status === 422)
              ) {
                throw new TadoError(
                  'invalid',
                  `tado refused this hot water schedule (${error.status}). Check the times; the ` +
                    'schedule was not changed.',
                );
              }
              throw error;
            } finally {
              // Forget even after a failure: the write may have landed (a quota refusal sent
              // nothing). The state's SCHEDULE_ON/OFF and next change follow the schedule too.
              if (!refusedForQuota) {
                forget(
                  context,
                  ['schedule', hotWaterScheduleKey(home.id)],
                  ['hotWater', `dhw:${home.id}`],
                );
              }
            }

            const { asOf, ...stale } = freshness(current);
            return jsonResult(
              {
                homeId: home.id,
                done: true,
                day,
                timeZone: home.timeZone,
                blocks,
                previousBlocks,
                previousAsOf: asOf,
                ...stale,
                undo:
                  'Call set_hot_water_schedule with the same day and previousBlocks to put it ' +
                  'back.',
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
