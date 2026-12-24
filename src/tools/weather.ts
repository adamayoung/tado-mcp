import { z } from 'zod';
import { id, parse } from '../tado/api.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';

const Reading = z.object({ timestamp: z.string().max(64).optional() });

/** my.tado.com `homes/{id}/weather`: tado's outside conditions for the home's location. */
const WeatherResponse = z.object({
  outsideTemperature: Reading.extend({
    celsius: z.number(),
    fahrenheit: z.number().optional(),
  }).optional(),
  solarIntensity: Reading.extend({ percentage: z.number() }).optional(),
  weatherState: Reading.extend({ value: z.string().max(64) }).optional(),
});

/** hops `airComfort`: freshness of the air and each room's comfort levels. */
const AirComfortResponse = z.object({
  freshness: z
    .object({
      value: z.string().max(32).optional(),
      lastOpenWindow: z.string().max(64).nullish(),
    })
    .nullish(),
  comfort: z
    .array(
      z.object({
        roomId: z.number().int(),
        temperatureLevel: z.string().max(32).nullish(),
        humidityLevel: z.string().max(32).nullish(),
      }),
    )
    .max(200)
    .nullish(),
});

/** Outside weather and indoor air comfort: one tado call each, cached. */
export const weatherTools: ToolModule = {
  name: 'weather',
  register(server, context) {
    server.registerTool(
      'get_weather',
      {
        title: 'Get outside weather',
        description:
          "The weather at the home's location as tado sees it: outside temperature (°C), solar " +
          'intensity (%) and the condition (e.g. SUN, CLOUDY_PARTLY, RAIN, NIGHT_CLEAR). Costs ' +
          'at most one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_weather', async () => {
          const home = resolveHome(context, homeId);
          const result = await cached(context, 'weather', `weather:${home.id}`, async () =>
            parse(WeatherResponse, await context.tado.get('my', `homes/${id(home.id)}/weather`)),
          );
          const { outsideTemperature, solarIntensity, weatherState } = result.value;
          return jsonResult(
            {
              homeId: home.id,
              outsideTemperatureCelsius: outsideTemperature?.celsius ?? null,
              solarIntensityPercent: solarIntensity?.percentage ?? null,
              condition: weatherState?.value ?? null,
              ...(outsideTemperature?.timestamp === undefined
                ? {}
                : { measuredAt: outsideTemperature.timestamp }),
              ...freshness(result),
            },
            { tadoCalls: result.fromCache ? 0 : 1, stale: result.stale },
          );
        }),
    );

    server.registerTool(
      'get_air_comfort',
      {
        title: 'Get indoor air comfort',
        description:
          "tado's air comfort view of the home: how fresh the air is (e.g. FRESH, FAIR, STALE), " +
          'when a window was last opened, and for each room whether it is COLD, COMFY, WARM or ' +
          'HOT and DRY, COMFY or HUMID (null when tado has no reading, usually because the valve ' +
          'is offline). Rooms are by roomId (list_rooms has their names). Costs ' +
          'at most one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_air_comfort', async () => {
          const home = resolveHome(context, homeId);
          const result = await cached(context, 'airComfort', `airComfort:${home.id}`, async () =>
            parse(
              AirComfortResponse,
              await context.tado.get('hops', `homes/${id(home.id)}/airComfort`),
            ),
          );
          const { freshness: air, comfort } = result.value;
          const rooms = (comfort ?? []).map((room) => ({
            roomId: room.roomId,
            temperature: room.temperatureLevel ?? null,
            humidity: room.humidityLevel ?? null,
          }));
          return jsonResult(
            {
              homeId: home.id,
              airFreshness: air?.value ?? null,
              lastOpenWindow: air?.lastOpenWindow ?? null,
              rooms,
              ...(rooms.some((room) => room.temperature === null || room.humidity === null)
                ? {
                    noReadingNote:
                      'tado has no comfort level where a room shows null, usually because its ' +
                      'valve or sensor is offline; get_room_state shows which rooms are.',
                  }
                : {}),
              ...freshness(result),
            },
            { rooms: rooms.length, tadoCalls: result.fromCache ? 0 : 1, stale: result.stale },
          );
        }),
    );
  },
};
