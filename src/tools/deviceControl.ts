import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, serial } from '../tado/api.js';
import type { Cached, CacheKind } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { jsonResult, runTool, WRITE } from './result.js';
import { forget, freshness, homeIdInput, resolveHome } from './shared.js';
import { allDevices, type Device, loadTopology, topologyKey } from './rooms.js';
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

/** Per-device settings on valves and sensors: temperature offset and child lock. */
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
        inputSchema: {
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
        },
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
        inputSchema: {
          homeId: homeIdInput,
          serialNumber: serialNumberInput,
          enabled: z.boolean().describe('true locks the valve buttons, false unlocks them.'),
        },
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
  },
};
