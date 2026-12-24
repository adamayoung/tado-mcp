import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, parse } from '../tado/api.js';
import type { Cached } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { jsonResult, READ_ONLY, runTool, WRITE } from './result.js';
import { cached, forget, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';

/** set_flow_temperature re-reads a setting cached longer ago than this, so its undo is current. */
const UNDO_MAX_AGE_MS = 5 * 60_000;
/** Schema bounds for the flow temperature cap; tado's own constraints are checked as read. */
const MIN_FLOW_CELSIUS = 20;
const MAX_FLOW_CELSIUS = 80;
const MAX_FEATURES = 200;
/** A cached "no OpenTherm" answer is re-checked after this: the boiler may be wired up since. */
const MISSING_MAX_AGE_MS = 60 * 60_000;

const NO_OPENTHERM =
  'Flow temperature optimisation needs a boiler connected to tado over OpenTherm (e.g. a ' +
  'Wireless Receiver X or Smart Thermostat X wired by OpenTherm); this home has none.';

/**
 * hops `features`: `{availableFeatures: string[]}` per node-tado-client; no answer has been
 * captured, so anything that isn't a short string is dropped.
 */
const FeaturesResponse = z.object({
  availableFeatures: z.array(z.unknown()).max(MAX_FEATURES).nullish().catch(null),
});

function featureNames(body: z.infer<typeof FeaturesResponse>): string[] {
  const names = (body.availableFeatures ?? []).filter(
    (name): name is string => typeof name === 'string' && name.length > 0 && name.length <= 64,
  );
  return [...new Set(names)].sort();
}

const celsius = z.number().nullish().catch(null);

/**
 * hops `settings/flowTemperatureOptimization` (node-tado-client, rleatherb sample). The OpenTherm
 * serial number tado also sends is not read: no tool needs it.
 */
const FlowResponse = z.object({
  maxFlowTemperature: celsius,
  maxFlowTemperatureConstraints: z.object({ min: celsius, max: celsius }).nullish().catch(null),
  hasMultipleBoilerControlDevices: z.boolean().nullish().catch(null),
  autoAdaptation: z
    .object({ enabled: z.boolean().nullish().catch(null), maxFlowTemperature: celsius })
    .nullish()
    .catch(null),
});
type Flow = z.infer<typeof FlowResponse>;

const featuresKey = (homeId: number) => `features:${homeId}`;
const flowKey = (homeId: number) => `flowTemperature:${homeId}`;
const flowPath = (homeId: number) => `homes/${id(homeId)}/settings/flowTemperatureOptimization`;

/** The setting, or null when the home has no OpenTherm boiler control (tado answers 404). */
function loadFlow(
  context: ToolContext,
  homeId: number,
  maxAgeMs?: number,
): Promise<Cached<Flow | null>> {
  return cached(
    context,
    'homeSettings',
    flowKey(homeId),
    async () => {
      try {
        return parse(FlowResponse, await context.tado.get('hops', flowPath(homeId)));
      } catch (error) {
        // Cached like any answer, so asking again costs nothing.
        if (isTadoError(error, 'not_found')) return null;
        throw error;
      }
    },
    maxAgeMs,
  );
}

/** The setting in our terms. */
function shape(flow: Flow) {
  return {
    maxFlowTemperatureCelsius: flow.maxFlowTemperature ?? null,
    minAllowedCelsius: flow.maxFlowTemperatureConstraints?.min ?? null,
    maxAllowedCelsius: flow.maxFlowTemperatureConstraints?.max ?? null,
    hasMultipleBoilerControlDevices: flow.hasMultipleBoilerControlDevices ?? null,
    autoAdaptation: {
      enabled: flow.autoAdaptation?.enabled ?? null,
      maxFlowTemperatureCelsius: flow.autoAdaptation?.maxFlowTemperature ?? null,
    },
  };
}

/**
 * How to put the previous setting back with set_flow_temperature's own inputs. Only what was
 * changed needs restoring, and only what tado reported can be.
 */
function undoHint(
  previous: { maxFlowTemperatureCelsius: number | null; autoAdaptation: boolean | null },
  changed: { cap: boolean; autoAdaptation: boolean },
): string {
  const args: string[] = [];
  const lost: string[] = [];
  if (changed.cap) {
    if (previous.maxFlowTemperatureCelsius === null) lost.push('the cap');
    else args.push(`maxFlowTemperatureCelsius ${previous.maxFlowTemperatureCelsius}`);
  }
  if (changed.autoAdaptation) {
    if (previous.autoAdaptation === null) lost.push('auto-adaptation');
    else args.push(`autoAdaptation ${previous.autoAdaptation}`);
  }
  const call =
    args.length === 0 ? '' : `Call set_flow_temperature with ${args.join(' and ')} to put it back.`;
  const note =
    lost.length === 0
      ? ''
      : `tado did not report the previous ${lost.join(' or ')}, so it cannot be put back exactly.`;
  return [call, note].filter((part) => part !== '').join(' ');
}

/** The setting, re-asking tado when a cached "no OpenTherm" answer is over an hour old. */
async function loadFlowFresh(context: ToolContext, homeId: number, maxAgeMs?: number) {
  const result = await loadFlow(context, homeId, maxAgeMs);
  if (result.value !== null || !result.fromCache) return result;
  return loadFlow(context, homeId, Math.min(maxAgeMs ?? MISSING_MAX_AGE_MS, MISSING_MAX_AGE_MS));
}

/** Home-wide settings: optional features and the boiler's flow temperature cap. */
export const homeSettingsTools: ToolModule = {
  name: 'homeSettings',
  register(server, context) {
    server.registerTool(
      'get_home_features',
      {
        title: 'Get home features',
        description:
          'Which optional tado X features the home has, such as geofencing, open window ' +
          'detection or care & protect, as tado names them (sorted). Costs at most one tado API ' +
          'call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_home_features', async () => {
          const home = resolveHome(context, homeId);
          const result = await cached(context, 'homeSettings', featuresKey(home.id), async () =>
            featureNames(
              parse(
                FeaturesResponse,
                await context.tado.get('hops', `homes/${id(home.id)}/features`),
              ),
            ),
          );
          return jsonResult(
            { homeId: home.id, features: result.value, ...freshness(result) },
            { tadoCalls: result.fromCache ? 0 : 1, features: result.value.length },
          );
        }),
    );

    server.registerTool(
      'get_flow_temperature',
      {
        title: 'Get boiler flow temperature',
        description:
          "The home's flow temperature optimisation: the cap on the temperature (°C) of the " +
          'water the boiler sends to the radiators. A lower cap lets a condensing boiler run ' +
          'more efficiently, but rooms warm more slowly. minAllowedCelsius and maxAllowedCelsius ' +
          'are the range tado accepts. autoAdaptation, when enabled, lets tado tune the cap ' +
          'itself. Needs a boiler connected over OpenTherm; otherwise answers available false. ' +
          'Costs at most one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_flow_temperature', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadFlowFresh(context, home.id);
          const tadoCalls = result.fromCache ? 0 : 1;
          if (result.value === null) {
            return jsonResult(
              { homeId: home.id, available: false, note: NO_OPENTHERM, ...freshness(result) },
              { tadoCalls, available: false },
            );
          }
          return jsonResult(
            { homeId: home.id, available: true, ...shape(result.value), ...freshness(result) },
            { tadoCalls, available: true },
          );
        }),
    );

    server.registerTool(
      'set_flow_temperature',
      {
        title: 'Set boiler flow temperature',
        description:
          'Change the cap on the water temperature the boiler sends to the radiators, or turn ' +
          "tado's automatic tuning of that cap (autoAdaptation) on or off. Ask the user before " +
          'calling. It stays until changed again. Pass at least one of maxFlowTemperatureCelsius ' +
          'and autoAdaptation; the cap must be within the range get_flow_temperature reports. ' +
          'Needs a boiler connected over OpenTherm. Answers the previous setting: pass it back ' +
          'to undo. Costs one tado call, plus one to read the setting when it was not read in ' +
          'the last 5 minutes.',
        inputSchema: z.object({
          homeId: homeIdInput,
          maxFlowTemperatureCelsius: z
            .number()
            .int()
            .min(MIN_FLOW_CELSIUS)
            .max(MAX_FLOW_CELSIUS)
            .optional()
            .describe(
              'The new cap on the flow temperature, whole °C, within minAllowedCelsius and ' +
                'maxAllowedCelsius from get_flow_temperature. Leave out to keep it.',
            ),
          autoAdaptation: z
            .boolean()
            .optional()
            .describe(
              'true lets tado tune the cap itself; false turns that off. Leave out to keep it.',
            ),
        }),
        annotations: WRITE,
      },
      ({ homeId, maxFlowTemperatureCelsius, autoAdaptation }) =>
        runTool(
          context,
          'set_flow_temperature',
          async () => {
            const home = resolveHome(context, homeId);
            if (maxFlowTemperatureCelsius === undefined && autoAdaptation === undefined) {
              throw new TadoError(
                'invalid',
                'Pass maxFlowTemperatureCelsius, autoAdaptation, or both.',
              );
            }

            // The previous setting is the undo, and holds the range tado accepts.
            const current = await loadFlowFresh(context, home.id, UNDO_MAX_AGE_MS);
            if (current.value === null) throw new TadoError('invalid', NO_OPENTHERM);
            const previous = shape(current.value);
            if (maxFlowTemperatureCelsius !== undefined) {
              const min = previous.minAllowedCelsius;
              const max = previous.maxAllowedCelsius;
              if (
                (min !== null && maxFlowTemperatureCelsius < min) ||
                (max !== null && maxFlowTemperatureCelsius > max)
              ) {
                throw new TadoError(
                  'invalid',
                  `maxFlowTemperatureCelsius must be from ${min ?? MIN_FLOW_CELSIUS} to ` +
                    `${max ?? MAX_FLOW_CELSIUS} °C for this boiler.`,
                );
              }
            }

            const body: Record<string, unknown> = {};
            if (maxFlowTemperatureCelsius !== undefined) {
              body.maxFlowTemperature = maxFlowTemperatureCelsius;
            }
            if (autoAdaptation !== undefined) body.autoAdaptation = { enabled: autoAdaptation };

            try {
              await context.tado.send('PATCH', 'hops', flowPath(home.id), body);
            } catch (error) {
              // Forget unless nothing was sent: the write may have landed.
              if (!isTadoError(error, 'rate_limited')) {
                forget(context, ['homeSettings', flowKey(home.id)]);
              }
              if (
                isTadoError(error, 'rejected') &&
                (error.status === 400 || error.status === 422)
              ) {
                throw new TadoError(
                  'invalid',
                  `tado refused this flow temperature setting (${error.status}); nothing was ` +
                    'changed.',
                );
              }
              throw error;
            }
            forget(context, ['homeSettings', flowKey(home.id)]);

            const before = {
              maxFlowTemperatureCelsius: previous.maxFlowTemperatureCelsius,
              autoAdaptation: previous.autoAdaptation.enabled,
            };
            const { asOf, ...stale } = freshness(current);
            return jsonResult(
              {
                homeId: home.id,
                maxFlowTemperatureCelsius:
                  maxFlowTemperatureCelsius ?? previous.maxFlowTemperatureCelsius,
                autoAdaptation: autoAdaptation ?? previous.autoAdaptation.enabled,
                previous: before,
                previousAsOf: asOf,
                ...stale,
                undo: undoHint(before, {
                  cap: maxFlowTemperatureCelsius !== undefined,
                  autoAdaptation: autoAdaptation !== undefined,
                }),
              },
              {
                tadoCalls: current.fromCache ? 1 : 2,
                changedCap: maxFlowTemperatureCelsius !== undefined,
                changedAutoAdaptation: autoAdaptation !== undefined,
              },
            );
          },
          { write: true },
        ),
    );
  },
};
