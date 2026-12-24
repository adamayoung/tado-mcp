import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id } from '../tado/api.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { loadHotWater, summarise } from './hotWater.js';
import { loadHomeState, presenceMode } from './presence.js';
import { errorResult, jsonResult, runTool, WRITE } from './result.js';
import { ASK_TADO_NOW, forget, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';

/** Used when tado hasn't told us the hot water's own range. */
const DEFAULT_SETPOINT_RANGE = { min: 30, max: 65 };

const HOT_WATER_ACTIONS = ['boost', 'stop_boost', 'setpoint', 'resume_schedule'] as const;
type HotWaterAction = (typeof HOT_WATER_ACTIONS)[number];

/** Hops paths and bodies for each hot water action. */
function hotWaterRequest(
  action: HotWaterAction,
  setpoint: number | undefined,
): { path: string; body?: unknown } {
  switch (action) {
    case 'boost':
      return { path: 'boost', body: { boost: 'ON' } };
    case 'stop_boost':
      // boost OFF leaves a lingering manual OFF with no end (seen live); resuming the schedule
      // ends the boost and hands back to the schedule.
      return { path: 'resumeSchedule' };
    case 'setpoint':
      return { path: 'manualControl', body: { setpoint } };
    case 'resume_schedule':
      return { path: 'resumeSchedule' };
  }
}

/**
 * Presence changes every room's target (away temperatures), so forget the room state as well as
 * the presence itself.
 */
function forgetPresence(context: ToolContext, homeId: number): void {
  forget(context, ['presence', `state:${homeId}`], ['roomState', `rooms:${homeId}`]);
}

/** Write tools for the home's presence (home, away, automatic) and its hot water. */
export const presenceControlTools: ToolModule = {
  name: 'presenceControl',
  register(server, context) {
    server.registerTool(
      'set_presence',
      {
        title: 'Set home presence',
        description:
          'Set the home to HOME or AWAY by hand (tado heats as if someone is in, or switches to ' +
          'away temperatures), or back to auto, where geofencing on the phones decides. A ' +
          'manual setting stays until it is set again or set back to auto. Auto needs a tado ' +
          'subscription (Auto-Assist). Returns the previous presence and mode so the change can ' +
          'be undone. Costs two tado API calls.',
        inputSchema: z.object({
          homeId: homeIdInput,
          mode: z
            .enum(['home', 'away', 'auto'])
            .describe('home or away to set presence by hand; auto to hand back to geofencing.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, mode }) =>
        runTool(
          context,
          'set_presence',
          async () => {
            const home = resolveHome(context, homeId);
            const previous = await loadHomeState(context, home, ASK_TADO_NOW);
            let tadoCalls = previous.fromCache ? 0 : 1;
            const path = `homes/${id(home.id)}/presenceLock`;
            try {
              tadoCalls += 1;
              if (mode === 'auto') await context.tado.send('DELETE', 'my', path);
              else
                await context.tado.send('PUT', 'my', path, {
                  homePresence: mode === 'home' ? 'HOME' : 'AWAY',
                });
            } catch (error) {
              // A refused or failed write may still have changed something; a quota refusal
              // sent nothing, and keeping the entry lets reads serve it stale.
              if (!isTadoError(error, 'rate_limited')) forgetPresence(context, home.id);
              if (mode === 'auto' && isTadoError(error, 'rejected') && error.status === 422) {
                return errorResult(
                  'tado would not hand presence back to geofencing. That needs a tado ' +
                    'subscription (Auto-Assist); presence may also already be automatic.',
                  'invalid',
                );
              }
              throw error;
            }
            forgetPresence(context, home.id);
            const locked = previous.value.presenceLocked;
            const was = {
              presence: previous.value.presence,
              mode: presenceMode(previous.value),
            };
            return jsonResult(
              {
                homeId: home.id,
                done: true,
                ...(mode === 'auto'
                  ? { mode: 'auto', note: 'Geofencing now decides whether the home is occupied.' }
                  : { presence: mode === 'home' ? 'HOME' : 'AWAY', mode: 'manual' }),
                previous: was,
                previousAsOf: freshness(previous).asOf,
                // Only a home tado says is on geofencing (presenceLocked false) goes back to auto:
                // without a subscription the field is missing and tado refuses auto.
                undo:
                  locked === false
                    ? 'set_presence with mode auto'
                    : `set_presence with mode ${was.presence.toLowerCase()}`,
              },
              // Presence itself never goes in the audit log: only what it cost.
              { tadoCalls },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'set_hot_water',
      {
        title: 'Control hot water',
        description:
          'Control the hot water. boost turns it on for 60 minutes, then it returns to the ' +
          'schedule; stop_boost ends a boost early and returns to the schedule. setpoint sets ' +
          'the target temperature by hand (setpointCelsius, within the range get_hot_water_state reports, else 30-65 °C) ' +
          'until the schedule is resumed. resume_schedule goes back to the schedule. Returns ' +
          'the previous state so the change can be undone. Costs two tado API calls.',
        inputSchema: z.object({
          homeId: homeIdInput,
          action: z
            .enum(HOT_WATER_ACTIONS)
            .describe('boost, stop_boost, setpoint (needs setpointCelsius) or resume_schedule.'),
          setpointCelsius: z
            .number()
            .min(10)
            .max(80)
            .optional()
            .describe('Target water temperature in °C, for action setpoint only.'),
        }),
        annotations: WRITE,
      },
      ({ homeId, action, setpointCelsius }) =>
        runTool(
          context,
          'set_hot_water',
          async () => {
            const home = resolveHome(context, homeId);
            if (action === 'setpoint' && setpointCelsius === undefined) {
              throw new TadoError('invalid', 'Pass setpointCelsius with action setpoint.');
            }
            if (action !== 'setpoint' && setpointCelsius !== undefined) {
              throw new TadoError('invalid', 'setpointCelsius only goes with action setpoint.');
            }
            const previous = await loadHotWater(context, home, ASK_TADO_NOW);
            let tadoCalls = previous.fromCache ? 0 : 1;
            const before = previous.value;
            if (before === null) {
              return jsonResult(
                {
                  homeId: home.id,
                  done: false,
                  available: false,
                  note: 'tado does not control hot water in this home, so nothing was changed.',
                },
                { tadoCalls, action, available: false },
              );
            }

            let setpoint: number | undefined;
            if (setpointCelsius !== undefined) {
              const min = before.setpointConstraints?.min ?? DEFAULT_SETPOINT_RANGE.min;
              const max = before.setpointConstraints?.max ?? DEFAULT_SETPOINT_RANGE.max;
              setpoint = Math.round(setpointCelsius * 10) / 10;
              if (setpoint < min || setpoint > max) {
                throw new TadoError(
                  'invalid',
                  `setpointCelsius must be between ${min} and ${max} °C for this hot water.`,
                );
              }
            }

            const request = hotWaterRequest(action, setpoint);
            try {
              tadoCalls += 1;
              await context.tado.send(
                'POST',
                'hops',
                `homes/${id(home.id)}/programmer/domesticHotWater/${request.path}`,
                request.body,
              );
            } catch (error) {
              // A refused or failed write may still have changed something; a quota refusal
              // sent nothing, and keeping the entry lets reads serve it stale.
              if (!isTadoError(error, 'rate_limited'))
                forget(context, ['hotWater', `dhw:${home.id}`]);
              if (isTadoError(error, 'not_found')) {
                return errorResult(
                  'tado says this home has no hot water it controls, so nothing was changed.',
                  'not_found',
                );
              }
              throw error;
            }
            forget(context, ['hotWater', `dhw:${home.id}`]);

            const was = summarise(before);
            return jsonResult(
              {
                homeId: home.id,
                done: true,
                action,
                ...(setpoint === undefined ? {} : { setpointCelsius: setpoint }),
                note: NOTES[action],
                previous: was,
                previousAsOf: freshness(previous).asOf,
                undo: undoHint(action, was),
              },
              // The action is audited; the setpoint (a temperature) is not.
              { tadoCalls, action },
            );
          },
          { write: true },
        ),
    );
  },
};

const NOTES: Record<HotWaterAction, string> = {
  boost: 'Hot water is boosted for 60 minutes, then follows the schedule again.',
  stop_boost: 'The boost is ended and hot water follows the schedule again.',
  setpoint: 'Hot water is held at this temperature until the schedule is resumed.',
  resume_schedule: 'Hot water follows the schedule again.',
};

/** How to put back what was there before, in terms of this tool. */
function undoHint(action: HotWaterAction, was: ReturnType<typeof summarise>): string {
  // The boost has to end first when that is what we started.
  const first = action === 'boost' ? 'set_hot_water with action stop_boost' : undefined;
  if (was.mode === 'off' || (was.mode === 'manual' && was.on === false)) {
    return (
      'The hot water was turned off by hand, which this tool cannot do: turn it off again in the ' +
      `tado app. ${first ?? 'set_hot_water with action resume_schedule'} returns it to its ` +
      'schedule, which may heat the water.'
    );
  }
  if (was.mode === 'manual') {
    if (typeof was.setpointCelsius !== 'number') {
      return (
        'The hot water was set by hand to a temperature tado did not report: set it again in the ' +
        `tado app. ${first ?? 'set_hot_water with action resume_schedule'} returns it to its schedule.`
      );
    }
    const setpoint = `action setpoint and setpointCelsius ${was.setpointCelsius}`;
    return first === undefined
      ? `set_hot_water with ${setpoint}`
      : `${first}, then again with ${setpoint} (the hot water was set by hand)`;
  }
  if (first !== undefined) return first;
  if (was.mode === 'boost') return 'set_hot_water with action boost';
  return 'set_hot_water with action resume_schedule';
}
