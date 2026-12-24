import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, parse } from '../tado/api.js';
import type { Cached } from '../tado/cache.js';
import { TadoError } from '../tado/errors.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome, roomIdInput } from './shared.js';
import type { ToolModule } from './types.js';

// tado's answers, parsed leniently: tado adds fields freely, and some are null when a feature is
// off. Only what the tools return is read.

const text = z.string().max(200);
const nullableNumber = z.number().nullable().optional();

const Termination = z
  .object({
    type: text.nullable().optional(),
    remainingTimeInSeconds: nullableNumber,
    projectedExpiry: text.nullable().optional(),
    durationInSeconds: nullableNumber,
  })
  .nullable()
  .optional();

const Setting = z
  .object({
    power: text.nullable().optional(),
    temperature: z.object({ value: nullableNumber }).nullable().optional(),
  })
  .nullable()
  .optional();

const Device = z.object({
  serialNumber: text.optional(),
  type: text.optional(),
  connection: z.object({ state: text.nullable().optional() }).nullable().optional(),
  batteryState: text.nullable().optional(),
  mountingState: text.nullable().optional(),
  firmwareVersion: text.nullable().optional(),
  // Lenient: only valves and sensors have these, and no source pins their types down.
  temperatureAsMeasured: z.number().nullish().catch(null),
  temperatureOffset: z.number().nullish().catch(null),
  childLockEnabled: z.boolean().nullish().catch(null),
});
export type Device = z.infer<typeof Device>;

const RoomsAndDevicesResponse = z.object({
  rooms: z
    .array(
      z.object({
        roomId: z.number().int(),
        roomName: text.optional(),
        deviceManualControlTermination: Termination,
        devices: z.array(Device).max(50).optional(),
      }),
    )
    .max(100),
  otherDevices: z.array(Device).max(50).optional(),
});
type RoomsAndDevices = z.infer<typeof RoomsAndDevicesResponse>;

const Room = z.object({
  id: z.number().int(),
  name: text.optional(),
  sensorDataPoints: z
    .object({
      insideTemperature: z.object({ value: nullableNumber }).nullable().optional(),
      humidity: z.object({ percentage: nullableNumber }).nullable().optional(),
    })
    .nullable()
    .optional(),
  setting: Setting,
  manualControlTermination: Termination,
  boostMode: Termination,
  heatingPower: z.object({ percentage: nullableNumber }).nullable().optional(),
  connection: z.object({ state: text.nullable().optional() }).nullable().optional(),
  openWindow: z
    .object({ activated: z.boolean().nullable().optional(), expiryInSeconds: nullableNumber })
    .nullable()
    .optional(),
  nextScheduleChange: z
    .object({ start: text.nullable().optional(), setting: Setting })
    .nullable()
    .optional(),
  nextTimeBlock: z.object({ start: text.nullable().optional() }).nullable().optional(),
});
type Room = z.infer<typeof Room>;
const RoomsResponse = z.array(Room).max(100);

const ScheduleResponse = z.object({
  // Shape not confirmed by any source; only a string `name` is used.
  room: z.unknown().optional(),
  schedule: z
    .array(
      z.object({
        dayType: text,
        start: text,
        end: text,
        setting: Setting,
      }),
    )
    .max(500),
});

/** tado X device type codes, in words. Unknown codes pass through. */
const DEVICE_TYPES: Record<string, string> = {
  IB02: 'Bridge X',
  VA04: 'Radiator Valve X',
  SU04: 'Temperature Sensor X',
  TR04: 'Wireless Receiver X',
  RU04: 'Smart Thermostat X',
};

function device(raw: Device) {
  const type = raw.type ?? 'unknown';
  const connected = raw.connection?.state === 'CONNECTED';
  return {
    // The id set_temperature_offset and set_child_lock take.
    ...(raw.serialNumber === undefined ? {} : { serialNumber: raw.serialNumber }),
    type,
    model: DEVICE_TYPES[type] ?? type,
    connected,
    ...(raw.batteryState == null ? {} : { battery: raw.batteryState }),
    ...(raw.mountingState == null ? {} : { mounting: raw.mountingState }),
    ...(raw.firmwareVersion == null ? {} : { firmware: raw.firmwareVersion }),
    // tado keeps an offline device's last temperature: name it so it can't pass for a live one.
    ...(raw.temperatureAsMeasured == null
      ? {}
      : connected
        ? { measuredCelsius: raw.temperatureAsMeasured }
        : { lastKnownCelsius: raw.temperatureAsMeasured }),
    ...(raw.temperatureOffset == null ? {} : { offsetCelsius: raw.temperatureOffset }),
    ...(raw.childLockEnabled == null ? {} : { childLock: raw.childLockEnabled }),
  };
}

/**
 * Our names for when a manual change ends, and tado's. Same words as set_room_temperature and
 * set_manual_control_default take.
 */
export const UNTIL_TO_TADO = {
  next_schedule_change: 'NEXT_TIME_BLOCK',
  timer: 'TIMER',
  until_resumed: 'MANUAL',
} as const;
export type Until = keyof typeof UNTIL_TO_TADO;

export function untilFromTado(type: string | null | undefined): string | null {
  if (type == null) return null;
  const match = (Object.keys(UNTIL_TO_TADO) as Until[]).find((u) => UNTIL_TO_TADO[u] === type);
  return match ?? type;
}

export const topologyKey = (homeId: number) => `roomsAndDevices:${homeId}`;

/** Rooms and their devices in one hops call; the device writes read it too and forget it. */
export function loadTopology(
  context: ToolContext,
  homeId: number,
  maxAgeMs?: number,
): Promise<Cached<RoomsAndDevices>> {
  return cached(
    context,
    'topology',
    topologyKey(homeId),
    async () =>
      parse(
        RoomsAndDevicesResponse,
        await context.tado.get('hops', `homes/${id(homeId)}/roomsAndDevices`),
      ),
    maxAgeMs,
  );
}

/** Every device in the home, in rooms or not, with the room it is in. */
export function allDevices(topology: RoomsAndDevices): { roomId: number | null; device: Device }[] {
  return [
    ...topology.rooms.flatMap((room) =>
      (room.devices ?? []).map((device) => ({ roomId: room.roomId, device })),
    ),
    ...(topology.otherDevices ?? []).map((device) => ({ roomId: null, device })),
  ];
}

function setting(raw: z.infer<typeof Setting>) {
  if (raw == null) return null;
  const power = raw.power ?? 'UNKNOWN';
  return {
    power,
    targetCelsius: power === 'OFF' ? null : (raw.temperature?.value ?? null),
  };
}

function termination(raw: z.infer<typeof Termination>) {
  if (raw == null) return null;
  return {
    endsWhen: raw.type ?? 'UNKNOWN',
    ...(raw.remainingTimeInSeconds == null
      ? {}
      : { remainingMinutes: Math.ceil(raw.remainingTimeInSeconds / 60) }),
    ...(raw.projectedExpiry == null ? {} : { endsAt: raw.projectedExpiry }),
  };
}

const OFFLINE_NOTE =
  "This room's valve or sensor is offline, so there is no current reading. Any lastKnown values " +
  "are from before it dropped out, possibly days ago (tado doesn't say when); get_room_history " +
  'shows when it was offline. The setting is what tado wants, not what the valve is doing.';

/**
 * What a room measures. tado repeats an offline room's last readings for as long as it is offline,
 * with no timestamp, so those are only given as `lastKnown`, never as current.
 */
function readings(room: Room, connected: boolean) {
  const celsius = room.sensorDataPoints?.insideTemperature?.value ?? null;
  const humidityPercent = room.sensorDataPoints?.humidity?.percentage ?? null;
  if (connected) {
    return {
      currentCelsius: celsius,
      humidityPercent,
      heatingPowerPercent: room.heatingPower?.percentage ?? null,
    };
  }
  return {
    currentCelsius: null,
    humidityPercent: null,
    heatingPowerPercent: null,
    ...(celsius === null && humidityPercent === null
      ? {}
      : { lastKnown: { celsius, humidityPercent } }),
    offlineNote: OFFLINE_NOTE,
  };
}

export function roomState(room: Room) {
  const manual = termination(room.manualControlTermination);
  const boost = termination(room.boostMode);
  const connected = room.connection?.state === 'CONNECTED';
  return {
    roomId: room.id,
    name: room.name ?? null,
    connected,
    ...readings(room, connected),
    setting: setting(room.setting),
    mode: boost !== null ? 'boost' : manual !== null ? 'manual' : 'schedule',
    ...(manual === null ? {} : { manualControl: manual }),
    ...(boost === null ? {} : { boost }),
    openWindow: room.openWindow?.activated === true,
    ...(room.nextScheduleChange?.start == null
      ? {}
      : {
          nextScheduleChange: {
            at: room.nextScheduleChange.start,
            setting: setting(room.nextScheduleChange.setting),
          },
        }),
  };
}

/** Every room's live state in one hops call, shared by all rooms. */
export function loadRooms(context: ToolContext, homeId: number, maxAgeMs?: number) {
  return cached(
    context,
    'roomState',
    `rooms:${homeId}`,
    async () => parse(RoomsResponse, await context.tado.get('hops', `homes/${id(homeId)}/rooms`)),
    maxAgeMs,
  );
}

/** One room's weekly schedule, cached; set_schedule reads it too and forgets it after a write. */
export function loadSchedule(
  context: ToolContext,
  homeId: number,
  roomId: number,
  maxAgeMs?: number,
) {
  return cached(
    context,
    'schedule',
    scheduleKey(homeId, roomId),
    async () =>
      parse(
        ScheduleResponse,
        await context.tado.get('hops', `homes/${id(homeId)}/rooms/${id(roomId)}/schedule`),
      ),
    maxAgeMs,
  );
}

export const scheduleKey = (homeId: number, roomId: number) => `schedule:${homeId}:${roomId}`;

function roomName(room: unknown): string | null {
  if (typeof room !== 'object' || room === null || !('name' in room)) return null;
  const { name } = room;
  return typeof name === 'string' ? name.slice(0, 200) : null;
}

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/** Rooms, their devices, live state and weekly schedules. */
export const roomTools: ToolModule = {
  name: 'rooms',
  register(server, context) {
    server.registerTool(
      'list_rooms',
      {
        title: 'List rooms',
        description:
          'List the rooms in a home, each with a roomId for the other tools, its name and its ' +
          'devices, plus devices not in a room such as the bridge. Each device has its ' +
          'serialNumber (the id set_temperature_offset and set_child_lock take), model, ' +
          'connected or not, battery state, firmware, and for valves and sensors the ' +
          'temperature it measures (measuredCelsius, °C, as of asOf; an offline device has ' +
          'lastKnownCelsius instead, which may be days old), its temperature offset ' +
          '(offsetCelsius, °C) and child lock. Cached for hours, so usually costs no tado API ' +
          'calls. For live room temperatures use get_room_state.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'list_rooms', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadTopology(context, home.id);
          const rooms = result.value.rooms.map((room) => {
            const defaultEnd = termination(room.deviceManualControlTermination);
            return {
              roomId: room.roomId,
              name: room.roomName ?? null,
              devices: (room.devices ?? []).map(device),
              ...(defaultEnd === null
                ? {}
                : {
                    manualControlDefault: {
                      // In set_manual_control_default's words; endsWhen is tado's.
                      until: untilFromTado(room.deviceManualControlTermination?.type),
                      endsWhen: defaultEnd.endsWhen,
                      ...(room.deviceManualControlTermination?.durationInSeconds == null
                        ? {}
                        : {
                            durationMinutes: Math.round(
                              room.deviceManualControlTermination.durationInSeconds / 60,
                            ),
                          }),
                    },
                  }),
            };
          });
          const otherDevices = (result.value.otherDevices ?? []).map(device);
          const attention = [...rooms.flatMap((room) => room.devices), ...otherDevices].filter(
            (d) => !d.connected || (d.battery !== undefined && d.battery !== 'NORMAL'),
          ).length;
          return jsonResult(
            {
              homeId: home.id,
              rooms,
              otherDevices,
              devicesNeedingAttention: attention,
              ...freshness(result),
            },
            {
              rooms: rooms.length,
              tadoCalls: result.fromCache ? 0 : 1,
            },
          );
        }),
    );

    server.registerTool(
      'get_room_state',
      {
        title: 'Get room state',
        description:
          'Live state of every room in a home, or of one room: current temperature (°C), ' +
          'humidity (%), target setting, heating power (%), whether it follows the schedule or ' +
          'a manual override or boost (and when that ends), open window, connection and the ' +
          'next schedule change. A room whose valve is offline (connected false) has no current ' +
          'readings, only lastKnown ones that may be days old. One tado call covers all rooms and is cached for a few ' +
          'minutes, so ask for all rooms rather than one at a time.',
        inputSchema: z.object({
          homeId: homeIdInput,
          roomId: roomIdInput.optional().describe('Only this room. Leave out for every room.'),
        }),
        annotations: READ_ONLY,
      },
      ({ homeId, roomId }) =>
        runTool(context, 'get_room_state', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadRooms(context, home.id);
          const rooms =
            roomId === undefined ? result.value : result.value.filter((room) => room.id === roomId);
          if (rooms.length === 0 && roomId !== undefined) {
            throw new TadoError('not_found', 'No such room');
          }
          return jsonResult(
            { homeId: home.id, rooms: rooms.map(roomState), ...freshness(result) },
            {
              rooms: rooms.length,
              oneRoom: roomId !== undefined,
              tadoCalls: result.fromCache ? 0 : 1,
            },
          );
        }),
    );

    server.registerTool(
      'get_schedule',
      {
        title: 'Get room schedule',
        description:
          "One room's weekly heating schedule: for each day, the time blocks (HH:MM, end up to " +
          '24:00, in the home time zone) with power and target temperature (°C). Cached for ' +
          'hours; costs at most one tado call.',
        inputSchema: z.object({ homeId: homeIdInput, roomId: roomIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId, roomId }) =>
        runTool(context, 'get_schedule', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadSchedule(context, home.id, roomId);
          const byDay = new Map<string, { start: string; end: string; setting: unknown }[]>();
          for (const block of result.value.schedule) {
            const blocks = byDay.get(block.dayType) ?? [];
            blocks.push({ start: block.start, end: block.end, setting: setting(block.setting) });
            byDay.set(block.dayType, blocks);
          }
          const order = (day: string) => {
            const index = DAYS.indexOf(day);
            return index === -1 ? DAYS.length : index;
          };
          const days = [...byDay.entries()]
            .sort(([a], [b]) => order(a) - order(b))
            .map(([day, blocks]) => ({
              day,
              blocks: blocks.sort((a, b) => a.start.localeCompare(b.start)),
            }));
          return jsonResult(
            {
              homeId: home.id,
              roomId,
              name: roomName(result.value.room),
              timeZone: home.timeZone,
              days,
              ...freshness(result),
            },
            {
              blocks: result.value.schedule.length,
              tadoCalls: result.fromCache ? 0 : 1,
            },
          );
        }),
    );
  },
};
