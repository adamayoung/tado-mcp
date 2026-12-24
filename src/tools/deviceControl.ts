import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, serial } from '../tado/api.js';
import type { Cached, CacheKind } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { jsonResult, runTool, WRITE } from './result.js';
import { forget, freshness, homeIdInput, resolveHome, roomIdInput } from './shared.js';
import {
  allDevices,
  type Device,
  loadTopology,
  topologyKey,
  UNTIL_TO_TADO,
  untilFromTado,
} from './rooms.js';
import type { ToolModule } from './types.js';

/** tado's own app range for a device temperature offset. */
const MAX_OFFSET = 9.9;
/** The writes re-read devices cached longer ago than this, so their undo is current. */
const UNDO_MAX_AGE_MS = 5 * 60_000;

const serialNumberInput = z
  .string()
  .min(4)
  .max(32)
  .regex(/^[A-Z0-9]+$/)
  .describe('The device serialNumber from list_rooms, e.g. VA followed by digits.');

interface Found {
  roomId: number | null;
  device: Device;
  topology: Cached<unknown>;
}

/** The device as tado last reported it: the before state, and proof it is in this home. */
async function findDevice(context: ToolContext, homeId: number, serialNumber: string) {
  const topology = await loadTopology(context, homeId, UNDO_MAX_AGE_MS);
  const match = allDevices(topology.value).find((d) => d.device.serialNumber === serialNumber);
  if (match === undefined) {
    throw new TadoError(
      'invalid',
      'No device with that serialNumber in this home. Call list_rooms for the devices.',
    );
  }
  return { ...match, topology } satisfies Found;
}

/**
 * One PATCH of a device's settings. Forgets the topology, and any other entries the change
 * reaches, unless tado was never asked (quota refusal).
 */
async function patchDevice(
  context: ToolContext,
  homeId: number,
  serialNumber: string,
  body: Record<string, unknown>,
  refused: string,
  also: [CacheKind, string][] = [],
) {
  const changed: [CacheKind, string][] = [['topology', topologyKey(homeId)], ...also];
  try {
    await context.tado.send(
      'PATCH',
      'hops',
      `homes/${id(homeId)}/roomsAndDevices/devices/${serial(serialNumber)}`,
      body,
    );
  } catch (error) {
    // Forget even after a failure, which may have landed; a quota refusal sent nothing.
    if (!isTadoError(error, 'rate_limited')) forget(context, ...changed);
    if (isTadoError(error, 'rejected') && (error.status === 400 || error.status === 422)) {
      throw new TadoError('invalid', `${refused} (${error.status}); nothing was changed.`);
    }
    throw error;
  }
  forget(context, ...changed);
}

/** Round to 0.1 the same way either side of zero, so a negative offset undoes exactly. */
function tenths(value: number): number {
  return (Math.sign(value) * Math.round(Math.abs(value) * 10)) / 10 || 0; // no -0
}

function previousFreshness(found: Found) {
  const { asOf, ...stale } = freshness(found.topology);
  return { previousAsOf: asOf, ...stale };
}

/**
 * tado's app answer to the identifyDevice mutation. Only `success` is read: tado's own failure
 * text is never passed on.
 */
const IdentifyAnswer = z
  .object({
    data: z
      .object({
        identifyDevice: z.object({ success: z.boolean().nullish() }).nullish(),
      })
      .nullish(),
    errors: z.array(z.unknown()).max(50).nullish(),
  })
  .nullish()
  .catch(undefined);

const IDENTIFY_MUTATION =
  'mutation IdentifyDevice($deviceId: ID!) { identifyDevice(deviceId: $deviceId) { success failureReason } }';

/**
 * Make a device flash. hops `POST roomsAndDevices/devices/{serial}/identify` (tado_hijack, HeeroML)
 * is tried first; when hops has no such endpoint (404 or 405, so nothing happened) the app's
 * GraphQL `identifyDevice` mutation (ha-tado-x-enhanced) is tried once instead. Answers which one
 * worked.
 */
async function identify(
  context: ToolContext,
  homeId: number,
  serialNumber: string,
): Promise<{ via: 'hops' | 'graphql'; tadoCalls: number }> {
  try {
    await context.tado.send(
      'POST',
      'hops',
      `homes/${id(homeId)}/roomsAndDevices/devices/${serial(serialNumber)}/identify`,
    );
    return { via: 'hops', tadoCalls: 1 };
  } catch (error) {
    const missing =
      isTadoError(error, 'not_found') || (isTadoError(error, 'rejected') && error.status === 405);
    if (!missing) throw error;
  }
  const answer = IdentifyAnswer.parse(
    await context.tado.send('POST', 'graphql', 'graphql', {
      query: IDENTIFY_MUTATION,
      variables: { deviceId: `${id(homeId)}:LINE_X:${serial(serialNumber)}` },
    }),
  );
  const result = answer?.data?.identifyDevice;
  if (result == null && (answer?.errors?.length ?? 0) > 0) {
    // The request itself was refused (sign-in, permission or id format), not the device.
    throw new TadoError(
      'invalid',
      'tado refused the request to make this device flash; nothing was changed. This server ' +
        'may need updating for how tado identifies devices.',
    );
  }
  if (result?.success !== true) {
    throw new TadoError(
      'invalid',
      'tado could not make this device flash. It may be offline or asleep; check it is ' +
        'connected in list_rooms and try again in a minute.',
    );
  }
  return { via: 'graphql', tadoCalls: 2 };
}

/**
 * Per-device and per-room settings in roomsAndDevices: temperature offset, child lock, flashing a
 * device to find it, and how long a manual change on a device lasts.
 */
export const deviceControlTools: ToolModule = {
  name: 'deviceControl',
  register(server, context) {
    server.registerTool(
      'set_temperature_offset',
      {
        title: 'Set device temperature offset',
        description:
          "Correct a radiator valve's or temperature sensor's reading by an offset in °C: the " +
          'device reports what it measures plus the offset, and the room heats to that. Use a ' +
          'negative offset when the device reads higher than a trusted thermometer. Ask the ' +
          'user before calling. It stays until changed again. Get serialNumber, the measured ' +
          'temperature and the current offset from list_rooms. Answers the previous offset: ' +
          'pass it back to undo. Costs one tado call, plus one to read the devices when they ' +
          'were not read in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          serialNumber: serialNumberInput,
          offsetCelsius: z
            .number()
            .min(-MAX_OFFSET)
            .max(MAX_OFFSET)
            .describe(
              `Offset °C, -${MAX_OFFSET} to ${MAX_OFFSET}, rounded to 0.1. 0 removes the ` +
                'correction.',
            ),
        }),
        annotations: WRITE,
      },
      ({ homeId, serialNumber, offsetCelsius }) =>
        runTool(
          context,
          'set_temperature_offset',
          async () => {
            const home = resolveHome(context, homeId);
            const offset = tenths(offsetCelsius);
            const found = await findDevice(context, home.id, serialNumber);
            const previous = found.device.temperatureOffset;
            if (previous == null) {
              throw new TadoError(
                'invalid',
                'This device has no temperature offset. Only radiator valves and temperature ' +
                  'sensors do.',
              );
            }
            await patchDevice(
              context,
              home.id,
              serialNumber,
              { temperatureOffset: offset },
              'tado refused this offset',
              // The offset shifts the temperature the room reports.
              [
                ['roomState', `rooms:${home.id}`],
                ['airComfort', `airComfort:${home.id}`],
              ],
            );
            return jsonResult(
              {
                homeId: home.id,
                roomId: found.roomId,
                serialNumber,
                offsetCelsius: offset,
                previous: { offsetCelsius: previous },
                ...previousFreshness(found),
                undo: 'Call set_temperature_offset with previous.offsetCelsius to put it back.',
              },
              { tadoCalls: found.topology.fromCache ? 1 : 2 },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'set_child_lock',
      {
        title: 'Set device child lock',
        description:
          "Turn a radiator valve's child lock on or off. While on, the valve's own buttons " +
          'do nothing; the app and the other tools still work. Ask the user before calling. ' +
          'It stays until changed again. Get serialNumber and the current lock from list_rooms. ' +
          'Answers the previous lock: pass it back to undo. Costs one tado call, plus one to ' +
          'read the devices when they were not read in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          serialNumber: serialNumberInput,
          enabled: z.boolean().describe('true locks the valve buttons, false unlocks them.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, serialNumber, enabled }) =>
        runTool(
          context,
          'set_child_lock',
          async () => {
            const home = resolveHome(context, homeId);
            const found = await findDevice(context, home.id, serialNumber);
            const previous = found.device.childLockEnabled;
            if (previous == null) {
              throw new TadoError(
                'invalid',
                'This device has no child lock. Only radiator valves do.',
              );
            }
            await patchDevice(
              context,
              home.id,
              serialNumber,
              { childLockEnabled: enabled },
              'tado refused this child lock change',
            );
            return jsonResult(
              {
                homeId: home.id,
                roomId: found.roomId,
                serialNumber,
                childLock: enabled,
                previous: { childLock: previous },
                ...previousFreshness(found),
                undo: 'Call set_child_lock with previous.childLock as enabled to put it back.',
              },
              { tadoCalls: found.topology.fromCache ? 1 : 2 },
            );
          },
          { write: true },
        ),
    );
    server.registerTool(
      'identify_device',
      {
        title: 'Identify device',
        description:
          'Make one tado device (radiator valve, sensor, thermostat, receiver or bridge) flash ' +
          'its light for a few seconds, so the user can tell which physical device it is. ' +
          'Changes no setting. Get serialNumber from list_rooms. Costs one or two tado calls, ' +
          'plus one to read the devices when they are not cached.',
        inputSchema: z.object({ homeId: homeIdInput, serialNumber: serialNumberInput }),
        annotations: WRITE,
      },
      ({ homeId, serialNumber }) =>
        runTool(
          context,
          'identify_device',
          async () => {
            const home = resolveHome(context, homeId);
            // Any cached copy proves the device is in this home; nothing here needs it fresh.
            const topology = await loadTopology(context, home.id);
            const match = allDevices(topology.value).find(
              (d) => d.device.serialNumber === serialNumber,
            );
            if (match === undefined) {
              throw new TadoError(
                'invalid',
                'No device with that serialNumber in this home. Call list_rooms for the devices.',
              );
            }
            const { via, tadoCalls } = await identify(context, home.id, serialNumber);
            return jsonResult(
              {
                homeId: home.id,
                roomId: match.roomId,
                serialNumber,
                identified: true,
                via,
                note: 'The device flashes for a few seconds; nothing was changed.',
              },
              { tadoCalls: tadoCalls + (topology.fromCache ? 0 : 1), via },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'set_manual_control_default',
      {
        title: "Set a room's manual change length",
        description:
          "Choose how long a temperature change made on a room's devices (turning a valve or " +
          'thermostat by hand, or a change in the tado app that uses the room default) lasts: ' +
          'until the next schedule change, for durationMinutes, or until resumed. This is the ' +
          'room\'s "manual control ends" setting in the tado app; it does not change the room ' +
          'now. list_rooms shows the current one as manualControlDefault.until. Ask the user ' +
          'before calling. It stays until changed again. Answers the previous setting: pass it ' +
          'back to undo. Costs one tado call, plus one to read the rooms when they were not read ' +
          'in the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput,
          until: z
            .enum(['next_schedule_change', 'timer', 'until_resumed'])
            .describe(
              'When a manual change ends: at the next schedule change, after durationMinutes, ' +
                'or only when resumed.',
            ),
          durationMinutes: z
            .number()
            .int()
            .min(5)
            .max(24 * 60)
            .optional()
            .describe('Minutes, 5 to 1440. Required when until is timer; leave out otherwise.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, roomId, until, durationMinutes }) =>
        runTool(
          context,
          'set_manual_control_default',
          async () => {
            const home = resolveHome(context, homeId);
            if (until === 'timer' && durationMinutes === undefined) {
              throw new TadoError('invalid', 'until timer needs durationMinutes.');
            }
            if (until !== 'timer' && durationMinutes !== undefined) {
              throw new TadoError(
                'invalid',
                'durationMinutes only goes with until timer; leave it out.',
              );
            }
            const topology = await loadTopology(context, home.id, UNDO_MAX_AGE_MS);
            const room = topology.value.rooms.find((candidate) => candidate.roomId === roomId);
            if (room === undefined) {
              throw new TadoError('invalid', 'No such room in this home. Call list_rooms.');
            }
            const before = room.deviceManualControlTermination;
            const previousSeconds = before?.durationInSeconds;
            const previousMinutes =
              before?.type === 'TIMER' && previousSeconds != null
                ? Math.round(previousSeconds / 60)
                : undefined;
            const previous = {
              until: untilFromTado(before?.type),
              ...(previousMinutes === undefined ? {} : { durationMinutes: previousMinutes }),
            };
            // Only a setting this tool's own inputs can express can be put back with it.
            const restorable =
              previous.until === 'next_schedule_change' ||
              previous.until === 'until_resumed' ||
              (previous.until === 'timer' &&
                previousMinutes !== undefined &&
                previousMinutes >= 5 &&
                previousMinutes <= 24 * 60);

            const termination = {
              type: UNTIL_TO_TADO[until],
              ...(durationMinutes === undefined ? {} : { durationInSeconds: durationMinutes * 60 }),
            };
            const changed: [CacheKind, string] = ['topology', topologyKey(home.id)];
            try {
              await context.tado.send(
                'PATCH',
                'hops',
                `homes/${id(home.id)}/roomsAndDevices/rooms/${id(roomId)}`,
                { deviceManualControlTermination: termination },
              );
            } catch (error) {
              if (!isTadoError(error, 'rate_limited')) forget(context, changed);
              if (
                isTadoError(error, 'rejected') &&
                (error.status === 400 || error.status === 422)
              ) {
                throw new TadoError(
                  'invalid',
                  `tado refused this setting (${error.status}); nothing was changed. Try a ` +
                    'whole number of hours or quarter hours.',
                );
              }
              throw error;
            }
            forget(context, changed);

            const { asOf, ...stale } = freshness(topology);
            return jsonResult(
              {
                homeId: home.id,
                roomId,
                until,
                ...(durationMinutes === undefined ? {} : { durationMinutes }),
                previous,
                previousAsOf: asOf,
                ...stale,
                undo: restorable
                  ? 'Call set_manual_control_default with previous.until (and ' +
                    'previous.durationMinutes when it is timer) to put it back.'
                  : 'The previous setting cannot be expressed with this tool, so it cannot be ' +
                    'put back exactly; set it in the tado app instead.',
              },
              { tadoCalls: topology.fromCache ? 1 : 2, until },
            );
          },
          { write: true },
        ),
    );
  },
};
