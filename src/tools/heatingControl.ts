import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id } from '../tado/api.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import type { Home } from '../tado/session.js';
import { jsonResult, runTool, WRITE, WRITE_DESTRUCTIVE } from './result.js';
import { loadRooms, roomState } from './rooms.js';
import {
  ASK_TADO_NOW,
  forget,
  freshness,
  homeIdInput,
  resolveHome,
  roomIdInput,
} from './shared.js';
import type { ToolModule } from './types.js';

const MIN_CELSIUS = 5;
const MAX_CELSIUS = 30;

/** tado's names for how long a manual setting lasts. */
const TERMINATIONS = {
  next_schedule_change: 'NEXT_TIME_BLOCK',
  timer: 'TIMER',
  until_resumed: 'MANUAL',
} as const;

/**
 * The state before a write, so the model can tell the user what changed and undo it. Always
 * asks tado (one call), because a change made in the tado app since the last read would be missing
 * from the undo. It also checks the room exists before we write to it.
 */
async function before(context: ToolContext, home: Home, roomId?: number) {
  const result = await loadRooms(context, home.id, ASK_TADO_NOW);
  const rooms =
    roomId === undefined ? result.value : result.value.filter((room) => room.id === roomId);
  if (roomId !== undefined && rooms.length === 0) {
    throw new TadoError('not_found', 'No such room');
  }
  return {
    rooms: rooms.map(roomState),
    asOf: freshness(result).asOf,
    tadoCalls: result.fromCache ? 0 : 1,
  };
}

/**
 * Send a heating write, then forget the room state so the next read asks tado. A write that fails
 * (timeout, 5xx, refusal) may still have landed, so forget then too; a quota refusal sent nothing,
 * and keeping the entry lets reads serve it stale.
 */
async function sendAndForget(
  context: ToolContext,
  home: Home,
  ...request: Parameters<ToolContext['tado']['send']>
): Promise<void> {
  try {
    await context.tado.send(...request);
  } catch (error) {
    if (!isTadoError(error, 'rate_limited')) forget(context, ['roomState', `rooms:${home.id}`]);
    throw error;
  }
  forget(context, ['roomState', `rooms:${home.id}`]);
}

const UNTIL_FOR_TERMINATION: Record<string, keyof typeof TERMINATIONS> = {
  NEXT_TIME_BLOCK: 'next_schedule_change',
  TIMER: 'timer',
  MANUAL: 'until_resumed',
};

type RoomBefore = ReturnType<typeof roomState>;

/**
 * The set_room_temperature arguments that put a room's manual override back, or undefined when it
 * had none (or one this tool can't express).
 */
function overrideArguments(previous: RoomBefore | undefined): string | undefined {
  if (previous?.mode !== 'manual' || previous.manualControl === undefined) return undefined;
  const until = UNTIL_FOR_TERMINATION[previous.manualControl.endsWhen];
  const setting = previous.setting;
  if (until === undefined || setting === null) return undefined;
  const what =
    setting.power === 'OFF'
      ? 'off: true'
      : setting.power === 'ON' && setting.targetCelsius !== null
        ? `temperatureCelsius ${setting.targetCelsius}`
        : undefined;
  if (what === undefined) return undefined;
  if (until !== 'timer') return `${what} and until ${until}`;
  const minutes = previous.manualControl.remainingMinutes;
  if (minutes === undefined) return undefined;
  return `${what}, until timer and durationMinutes ${Math.min(Math.max(minutes, 5), 24 * 60)}`;
}

/**
 * How to put a room back as it was. A room that was on its schedule goes back with
 * resume_schedule; one that had a manual override gets the same override again.
 */
function roomUndo(previous: RoomBefore | undefined): string {
  const override = overrideArguments(previous);
  if (override === undefined) {
    return 'resume_schedule with this roomId returns the room to its schedule.';
  }
  return (
    `The room had a manual override: set_room_temperature with ${override} puts it back; ` +
    'resume_schedule returns it to its schedule instead.'
  );
}

/**
 * How to put every room back after a home-wide action. resume_schedule alone would also drop
 * manual overrides (heating a room that was turned off by hand), so each one is set again after it.
 */
function homeUndo(rooms: RoomBefore[], resume: string): string {
  const manual = rooms.filter((room) => room.mode === 'manual');
  if (manual.length === 0) return resume;
  const steps = manual.map((room) => {
    const override = overrideArguments(room);
    return override === undefined
      ? `roomId ${room.roomId} had a manual override these tools can't set again (see previous)`
      : `set_room_temperature with roomId ${room.roomId}, ${override}`;
  });
  return (
    `${resume} That also drops the manual overrides some rooms had, so do these after it to put ` +
    `them back: ${steps.join('; ')}.`
  );
}

/** Heating writes: one room's temperature, open window mode, and home-wide quick actions. */
export const heatingControlTools: ToolModule = {
  name: 'heatingControl',
  register(server, context) {
    server.registerTool(
      'set_room_temperature',
      {
        title: 'Set room temperature',
        description:
          'Set one room to a target temperature (5 to 30 °C, in 0.1 steps) or turn its heating ' +
          'off, overriding the schedule. By default the override ends at the next scheduled ' +
          'change; it can instead last a number of minutes, or until resumed with ' +
          'resume_schedule. Ask the user before calling. Returns the room as it was before, so ' +
          'the change can be undone. Costs two tado API calls.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          temperatureCelsius: z
            .number()
            .min(MIN_CELSIUS)
            .max(MAX_CELSIUS)
            .optional()
            .describe('Target temperature in °C, 5 to 30. Leave out when off is true.'),
          off: z
            .boolean()
            .optional()
            .describe("Turn the room's heating off instead of setting a temperature."),
          until: z
            .enum(['next_schedule_change', 'timer', 'until_resumed'])
            .optional()
            .describe(
              'When the override ends: at the next schedule change (default), after ' +
                'durationMinutes, or only when resumed.',
            ),
          durationMinutes: z
            .number()
            .int()
            .min(5)
            .max(24 * 60)
            .optional()
            .describe('For until "timer": how long the override lasts, 5 to 1440 minutes.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, roomId, temperatureCelsius, off, until, durationMinutes }) =>
        runTool(
          context,
          'set_room_temperature',
          async () => {
            const end = until ?? 'next_schedule_change';
            if (off === true && temperatureCelsius !== undefined) {
              throw new TadoError('invalid', 'Pass either temperatureCelsius or off, not both.');
            }
            if (off !== true && temperatureCelsius === undefined) {
              throw new TadoError('invalid', 'Pass temperatureCelsius, or off: true.');
            }
            if (end === 'timer' && durationMinutes === undefined) {
              throw new TadoError('invalid', 'until "timer" needs durationMinutes.');
            }
            if (end !== 'timer' && durationMinutes !== undefined) {
              throw new TadoError('invalid', 'durationMinutes only goes with until "timer".');
            }
            const home = resolveHome(context, homeId);
            const previous = await before(context, home, roomId);

            const target =
              temperatureCelsius === undefined
                ? undefined
                : Math.round(temperatureCelsius * 10) / 10;
            const body = {
              setting:
                target === undefined
                  ? { power: 'OFF' }
                  : { power: 'ON', isBoost: false, temperature: { value: target } },
              termination: {
                type: TERMINATIONS[end],
                ...(durationMinutes === undefined
                  ? {}
                  : { durationInSeconds: durationMinutes * 60 }),
              },
            };
            await sendAndForget(
              context,
              home,
              'POST',
              'hops',
              `homes/${id(home.id)}/rooms/${id(roomId)}/manualControl`,
              body,
            );

            return jsonResult(
              {
                homeId: home.id,
                roomId,
                set: {
                  power: target === undefined ? 'OFF' : 'ON',
                  targetCelsius: target ?? null,
                  until: end,
                  ...(durationMinutes === undefined ? {} : { durationMinutes }),
                },
                previous: previous.rooms[0] ?? null,
                previousAsOf: previous.asOf,
                undo: roomUndo(previous.rooms[0]),
              },
              { tadoCalls: previous.tadoCalls + 1, off: target === undefined, until: end },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'resume_schedule',
      {
        title: 'Resume schedule',
        description:
          "End manual overrides and boost so heating follows the schedule again: one room's, or " +
          'every room in the home when roomId is left out. Ask the user before calling. Returns ' +
          'the rooms as they were before. Costs two tado API calls.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput.optional().describe('Only this room. Leave out for every room.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, roomId }) =>
        runTool(
          context,
          'resume_schedule',
          async () => {
            const home = resolveHome(context, homeId);
            const previous = await before(context, home, roomId);
            if (roomId === undefined) {
              await sendAndForget(
                context,
                home,
                'POST',
                'hops',
                `homes/${id(home.id)}/quickActions/resumeSchedule`,
              );
            } else {
              await sendAndForget(
                context,
                home,
                'DELETE',
                'hops',
                `homes/${id(home.id)}/rooms/${id(roomId)}/manualControl`,
              );
            }
            return jsonResult(
              {
                homeId: home.id,
                ...(roomId === undefined ? { allRooms: true } : { roomId }),
                resumed: true,
                previous: previous.rooms,
                previousAsOf: previous.asOf,
              },
              { tadoCalls: previous.tadoCalls + 1, allRooms: roomId === undefined },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'set_open_window',
      {
        title: 'Set open window mode',
        description:
          "Turn a room's open window mode on (heating pauses) or off (heating resumes). tado " +
          'only allows turning it on after it has detected an open window in that room; the ' +
          'tool reads the room back and says when it did not take effect. This is not the open ' +
          'window detection setting. Ask the user before calling. Costs three tado API calls.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          active: z.boolean().describe('true pauses heating for an open window; false ends it.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, roomId, active }) =>
        runTool(
          context,
          'set_open_window',
          async () => {
            const home = resolveHome(context, homeId);
            const previous = await before(context, home, roomId);
            try {
              await sendAndForget(
                context,
                home,
                active ? 'POST' : 'DELETE',
                'hops',
                `homes/${id(home.id)}/rooms/${id(roomId)}/openWindow`,
              );
            } catch (error) {
              if (isTadoError(error, 'rejected')) {
                throw new TadoError(
                  'invalid',
                  active
                    ? 'tado refused: open window mode can only be turned on after tado detects ' +
                        'an open window in this room.'
                    : 'tado refused: open window mode is not on in this room.',
                );
              }
              throw error;
            }
            // tado answers 204 to turning it on even when it has detected no open window, and
            // then changes nothing, so only the room's state says what happened.
            let after: boolean | undefined;
            try {
              after = (await before(context, home, roomId)).rooms[0]?.openWindow;
            } catch (error) {
              if (!isTadoError(error)) throw error;
            }
            if (after !== undefined && after !== active) {
              throw new TadoError(
                'invalid',
                active
                  ? 'tado accepted the request but open window mode did not turn on: it only ' +
                      'works after tado has detected an open window in this room. Nothing was ' +
                      'changed.'
                  : 'tado accepted the request but the room still shows open window mode on. ' +
                      'Check get_room_state in a minute.',
              );
            }
            return jsonResult(
              {
                homeId: home.id,
                roomId,
                openWindow: active,
                verified: after !== undefined,
                ...(after === undefined
                  ? {
                      note:
                        'tado accepted the request, but the room could not be read back to ' +
                        'confirm it. Check get_room_state.',
                    }
                  : {}),
                previousOpenWindow: previous.rooms[0]?.openWindow ?? null,
                previousAsOf: previous.asOf,
              },
              { tadoCalls: previous.tadoCalls + 2, active, verified: after !== undefined },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'boost_heating',
      {
        title: 'Boost heating',
        description:
          'Boost every room in the home to full heat for 30 minutes; tado X has no single-room ' +
          'boost. Ask the user before calling. resume_schedule without roomId ends it early, but ' +
          'also drops manual overrides: undo says how to put those back. ' +
          'Costs two tado API calls.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: WRITE,
      },
      ({ homeId }) =>
        runTool(
          context,
          'boost_heating',
          async () => {
            const home = resolveHome(context, homeId);
            const previous = await before(context, home);
            await sendAndForget(
              context,
              home,
              'POST',
              'hops',
              `homes/${id(home.id)}/quickActions/boost`,
            );
            return jsonResult(
              {
                homeId: home.id,
                boosted: true,
                minutes: 30,
                previous: previous.rooms,
                previousAsOf: previous.asOf,
                undo: homeUndo(previous.rooms, 'resume_schedule without roomId ends the boost.'),
              },
              { tadoCalls: previous.tadoCalls + 1 },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'turn_off_heating',
      {
        title: 'Turn off all heating',
        description:
          'Turn the heating off in every room of the home until resumed (it does not end by ' +
          'itself). Ask the user before calling. resume_schedule without roomId turns it back ' +
          'on, but also drops manual overrides: undo says how to put those back. Returns the ' +
          'rooms as they were before. Costs two tado API calls.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId }) =>
        runTool(
          context,
          'turn_off_heating',
          async () => {
            const home = resolveHome(context, homeId);
            const previous = await before(context, home);
            await sendAndForget(
              context,
              home,
              'POST',
              'hops',
              `homes/${id(home.id)}/quickActions/allOff`,
            );
            return jsonResult(
              {
                homeId: home.id,
                allOff: true,
                previous: previous.rooms,
                previousAsOf: previous.asOf,
                undo: homeUndo(
                  previous.rooms,
                  'resume_schedule without roomId turns heating back on.',
                ),
              },
              { tadoCalls: previous.tadoCalls + 1 },
            );
          },
          { write: true },
        ),
    );
  },
};
