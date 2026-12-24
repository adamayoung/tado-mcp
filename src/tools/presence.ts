import { z } from 'zod';
import { id, parse } from '../tado/api.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { cached, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';
import type { ToolContext } from '../mcp/context.js';
import type { Cached } from '../tado/cache.js';
import type { Home } from '../tado/session.js';

/** my.tado.com `homes/{id}/state`. `presenceLocked` is absent without a tado subscription. */
const HomeStateResponse = z.object({
  presence: z.string().max(32),
  presenceLocked: z.boolean().nullish(),
});

/**
 * my.tado.com `homes/{id}/mobileDevices`. Only what we report is parsed: bearing, distance and
 * device metadata are dropped here so they can't reach an answer or a log.
 */
const MobileDevicesResponse = z
  .array(
    z.object({
      name: z.string().max(200).optional(),
      settings: z.object({ geoTrackingEnabled: z.boolean().optional() }).optional(),
      location: z
        .object({ atHome: z.boolean().optional(), stale: z.boolean().optional() })
        .nullish(),
    }),
  )
  .max(100);

export type HomeState = z.infer<typeof HomeStateResponse>;

/**
 * How presence is decided. Only a home tado says is unlocked is on geofencing: without a
 * subscription `presenceLocked` is missing, and tado never switches presence by itself.
 */
export function presenceMode(state: HomeState): 'auto' | 'manual' {
  return state.presenceLocked === false ? 'auto' : 'manual';
}

/**
 * The home's presence through the cache (`state:{homeId}`, kind presence). Shared with
 * set_presence, which reports it as the previous state and can ask for it fresh with `maxAgeMs`.
 */
export function loadHomeState(
  context: ToolContext,
  home: Home,
  maxAgeMs?: number,
): Promise<Cached<HomeState>> {
  return cached(
    context,
    'presence',
    `state:${home.id}`,
    async () =>
      parse(HomeStateResponse, await context.tado.get('my', `homes/${id(home.id)}/state`)),
    maxAgeMs,
  );
}

const NO_GEOFENCING =
  'tado does not offer automatic presence for this home (it needs a tado subscription), so ' +
  'presence only changes when someone sets it.';

/** Whether anyone is home: the home's presence plus the phones tado tracks by geofencing. */
export const presenceTools: ToolModule = {
  name: 'presence',
  register(server, context) {
    server.registerTool(
      'get_presence',
      {
        title: 'Get home presence',
        description:
          'Whether tado thinks the home is occupied (HOME or AWAY), and whether that is decided ' +
          'automatically by geofencing or set by hand (always by hand without a tado ' +
          'subscription). With includePhones (the default), also ' +
          "each phone on the home's tado account: its name as set in tado, whether location " +
          'tracking is on, and whether it is at home. No locations. Costs at most two tado API ' +
          'calls (one without phones); answers are cached.',
        inputSchema: z.object({
          homeId: homeIdInput,
          includePhones: z
            .boolean()
            .optional()
            .describe('Also list the phones tado tracks and which are at home. Default true.'),
        }),
        annotations: READ_ONLY,
      },
      ({ homeId, includePhones }) =>
        runTool(context, 'get_presence', async () => {
          const home = resolveHome(context, homeId);
          const state = await loadHomeState(context, home);
          let tadoCalls = state.fromCache ? 0 : 1;
          const answer: Record<string, unknown> = {
            homeId: home.id,
            presence: state.value.presence,
            mode: presenceMode(state.value),
            ...(state.value.presenceLocked == null ? { modeNote: NO_GEOFENCING } : {}),
            ...freshness(state),
          };

          if (includePhones !== false) {
            const phones = await cached(context, 'phones', `phones:${home.id}`, async () =>
              parse(
                MobileDevicesResponse,
                await context.tado.get('my', `homes/${id(home.id)}/mobileDevices`),
              ),
            );
            if (!phones.fromCache) tadoCalls += 1;
            const list = phones.value.map((phone) => {
              const tracking = phone.settings?.geoTrackingEnabled === true;
              const location = tracking ? phone.location : undefined;
              return {
                name: phone.name ?? null,
                locationTracking: tracking,
                atHome: location?.atHome ?? null,
                ...(location?.stale === true ? { locationStale: true } : {}),
              };
            });
            answer.phones = list;
            answer.phonesAtHome = list.filter((phone) => phone.atHome === true).length;
            answer.phonesAsOf = new Date(phones.asOf).toISOString();
            if (phones.stale) answer.phonesStale = true;
          }

          // Presence itself never goes in the audit log: only what it cost.
          return jsonResult(answer, { tadoCalls, stale: state.stale });
        }),
    );
  },
};
