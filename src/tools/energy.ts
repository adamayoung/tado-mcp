import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import { id, opaqueId, parse } from '../tado/api.js';
import type { Cached } from '../tado/cache.js';
import { isTadoError, TadoError } from '../tado/errors.js';
import { checkDate, checkRealDate, dateInput, todayIn } from './dates.js';
import {
  errorResult,
  jsonResult,
  READ_ONLY,
  runTool,
  WRITE_ADD,
  WRITE_DESTRUCTIVE,
} from './result.js';
import { cached, forget, freshness, homeIdInput, resolveHome } from './shared.js';
import type { ToolModule } from './types.js';

const MAX_PRICE = 1000;
const MAX_READING = 1_000_000_000;
const MAX_ENTRIES = 5000;
/** The deletes re-read a list cached longer ago than this, so their undo is current. */
const UNDO_MAX_AGE_MS = 5 * 60_000;

const NO_ENERGY_IQ =
  'tado has no Energy IQ data for this home. Energy IQ may not be set up in the tado app ' +
  '(it needs a tariff or a meter reading entered there first).';

const ABOUT =
  "Energy IQ is tado's gas or electricity cost tracking, worked out from the meter readings and " +
  'tariffs the user enters in the tado app.';

/** tado ids come back as UUID strings; some clients see numbers. Either way we answer a string. */
const EntryId = z.union([z.string().min(1).max(64), z.number().int()]).transform(String);

/** Energy IQ endpoints are known from community clients only, so every field is lenient. */
const Tariff = z.object({
  id: EntryId,
  unit: z.string().max(16).nullish(),
  startDate: z.string().max(32).nullish(),
  endDate: z.string().max(32).nullish(),
  tariffInCents: z.number().nullish(),
});
type Tariff = z.infer<typeof Tariff>;

/** One client sees `{ tariffs: [...] }`, another a bare list. */
const TariffsResponse = z
  .union([
    z.array(Tariff).max(MAX_ENTRIES),
    z.object({ tariffs: z.array(Tariff).max(MAX_ENTRIES).nullish() }),
  ])
  .transform((body) => (Array.isArray(body) ? body : (body.tariffs ?? [])));

const Reading = z.object({
  id: EntryId,
  date: z.string().max(32).nullish(),
  reading: z.number().nullish(),
});
type Reading = z.infer<typeof Reading>;

const ReadingsResponse = z
  .union([
    z.array(Reading).max(MAX_ENTRIES),
    z.object({ readings: z.array(Reading).max(MAX_ENTRIES).nullish() }),
  ])
  .transform((body) => (Array.isArray(body) ? body : (body.readings ?? [])));

/**
 * What a POST answers: the new entry, or nothing. Community notes say tado can also refuse with a
 * 2xx carrying a `message` and no `id`.
 */
const AddAnswer = z
  .object({ id: EntryId.nullish().catch(undefined), message: z.unknown().optional() })
  .nullish()
  .catch(undefined);

const tariffsKey = (homeId: number) => `tariffs:${homeId}`;
const readingsKey = (homeId: number) => `meterReadings:${homeId}`;

function loadTariffs(
  context: ToolContext,
  homeId: number,
  maxAgeMs?: number,
): Promise<Cached<Tariff[]>> {
  return cached(
    context,
    'energy',
    tariffsKey(homeId),
    async () => parse(TariffsResponse, await getEnergy(context, tariffsPath(homeId))),
    maxAgeMs,
  );
}

function loadReadings(
  context: ToolContext,
  homeId: number,
  maxAgeMs?: number,
): Promise<Cached<Reading[]>> {
  return cached(
    context,
    'energy',
    readingsKey(homeId),
    async () => parse(ReadingsResponse, await getEnergy(context, readingsPath(homeId))),
    maxAgeMs,
  );
}

/** GET an Energy IQ list; a 404 means Energy IQ has nothing for this home, not a bad id. */
async function getEnergy(context: ToolContext, path: string): Promise<unknown> {
  try {
    return await context.tado.get('energy', path);
  } catch (error) {
    if (isTadoError(error, 'not_found')) throw new TadoError('invalid', NO_ENERGY_IQ);
    throw error;
  }
}

/** A YYYY-MM-DD day, from tado's date or date-time, so it can be passed back to an add tool. */
function day(value: string | null | undefined): string | null {
  if (value == null) return null;
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value;
}

const tariffsPath = (homeId: number) => `homes/${id(homeId)}/tariffs`;
const readingsPath = (homeId: number) => `homes/${id(homeId)}/meterReadings`;

/** Newest first by date; entries without a date go last. */
const newestFirst = (a: string | null | undefined, b: string | null | undefined) =>
  (b ?? '').localeCompare(a ?? '');

function shapeTariff(tariff: Tariff) {
  return {
    tariffId: tariff.id,
    unit: tariff.unit ?? null,
    pricePerUnit: tariff.tariffInCents ?? null,
    startDate: day(tariff.startDate),
    endDate: day(tariff.endDate),
  };
}

function shapeReading(reading: Reading) {
  return { readingId: reading.id, date: day(reading.date), reading: reading.reading ?? null };
}

/**
 * Find an entry before deleting it. The cached list may predate a change made in the tado app,
 * so when the id is missing from a cached copy, ask tado once more before saying it isn't there.
 */
async function findEntry<T extends { id: string }>(
  load: (maxAgeMs?: number) => Promise<Cached<T[]>>,
  entryId: string,
): Promise<{ result: Cached<T[]>; entry: T | undefined; reads: number }> {
  let result = await load(UNDO_MAX_AGE_MS);
  let reads = result.fromCache ? 0 : 1;
  let entry = result.value.find(
    (candidate) => candidate.id.toLowerCase() === entryId.toLowerCase(),
  );
  if (entry === undefined && result.fromCache && !result.stale) {
    result = await load(0);
    reads += result.fromCache ? 0 : 1;
    entry = result.value.find((candidate) => candidate.id.toLowerCase() === entryId.toLowerCase());
  }
  return { result, entry, reads };
}

/**
 * POST a new entry: exactly one call, never retried. Forgets the cached list (even after a
 * failure, which may have landed, unless the quota refusal means nothing was sent).
 */
async function addEntry(
  context: ToolContext,
  path: string,
  key: string,
  body: Record<string, unknown>,
  refused: (status: number) => string,
): Promise<string | null> {
  let answer: unknown;
  try {
    answer = await context.tado.send('POST', 'energy', path, body);
  } catch (error) {
    if (!isTadoError(error, 'rate_limited')) forget(context, ['energy', key]);
    if (isTadoError(error, 'rejected') && (error.status === 400 || error.status === 422)) {
      throw new TadoError('invalid', refused(error.status));
    }
    throw error;
  }
  forget(context, ['energy', key]);
  const parsed = AddAnswer.parse(answer);
  const newId = parsed?.id ?? null;
  if (newId === null && parsed?.message !== undefined) {
    // Never pass tado's own text on.
    throw new TadoError('invalid', refused(200));
  }
  return newId;
}

/** DELETE one entry: exactly one call, never retried; forgets the cached list. */
async function deleteEntry(context: ToolContext, path: string, key: string): Promise<void> {
  try {
    await context.tado.send('DELETE', 'energy', path);
  } catch (error) {
    if (!isTadoError(error, 'rate_limited')) forget(context, ['energy', key]);
    if (isTadoError(error, 'not_found')) {
      throw new TadoError('invalid', 'tado has no such entry any more: it was already deleted.');
    }
    throw error;
  }
  forget(context, ['energy', key]);
}

const notFound = (what: string, list: string): CallToolResult =>
  errorResult(`This home has no ${what} with that id. Call ${list} for the ids.`, 'not_found');

/** Energy IQ: tariffs and meter readings for tado's heating cost estimates. */
export const energyTools: ToolModule = {
  name: 'energy',
  register(server, context) {
    server.registerTool(
      'get_energy_tariffs',
      {
        title: 'Get energy tariffs',
        description:
          `${ABOUT} Lists the home's Energy IQ tariffs, newest start first: tariffId, unit ` +
          '(m3 for gas by volume, kWh), pricePerUnit (in the minor unit of the currency, e.g. ' +
          'pence or cents, per unit), startDate and endDate (YYYY-MM-DD; null when open-ended). ' +
          'Costs at most one tado API call; answers are cached.',
        inputSchema: z.object({ homeId: homeIdInput }),
        annotations: READ_ONLY,
      },
      ({ homeId }) =>
        runTool(context, 'get_energy_tariffs', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadTariffs(context, home.id);
          const tariffs = [...result.value]
            .sort((a, b) => newestFirst(a.startDate, b.startDate))
            .map(shapeTariff);
          return jsonResult(
            { homeId: home.id, tariffs, ...freshness(result) },
            { tadoCalls: result.fromCache ? 0 : 1, count: tariffs.length },
          );
        }),
    );

    server.registerTool(
      'add_energy_tariff',
      {
        title: 'Add energy tariff',
        description:
          `${ABOUT} Adds a tariff: the price per unit from startDate (to endDate, or open-ended). ` +
          'Ask the user before calling. Not idempotent: calling twice adds two tariffs. Answers ' +
          'the new tariffId when tado sends one; undo with delete_energy_tariff. Costs one tado ' +
          'API call.',
        inputSchema: z.object({
          homeId: homeIdInput,
          unit: z
            .enum(['m3', 'kWh'])
            .describe('What the price is per: m3 (gas metered by volume) or kWh.'),
          pricePerUnit: z
            .number()
            .gt(0)
            .max(MAX_PRICE)
            .describe(
              'Price per unit in the minor unit of the currency (pence or cents), above 0 and ' +
                `at most ${MAX_PRICE}, rounded to 2 decimals. If tado refuses it, try a whole number.`,
            ),
          startDate: dateInput('First day the tariff applies, YYYY-MM-DD.'),
          endDate: dateInput(
            'Last day the tariff applies, YYYY-MM-DD, on or after startDate. Leave out for ' +
              'open-ended.',
          ).optional(),
        }),
        annotations: WRITE_ADD,
      },
      ({ homeId, unit, pricePerUnit, startDate, endDate }) =>
        runTool(
          context,
          'add_energy_tariff',
          async () => {
            const home = resolveHome(context, homeId);
            checkRealDate(startDate);
            if (endDate !== undefined) {
              checkRealDate(endDate);
              if (endDate < startDate) {
                throw new TadoError('invalid', 'endDate must be on or after startDate.');
              }
            }
            const price = Math.round(pricePerUnit * 100) / 100;
            if (price <= 0) throw new TadoError('invalid', 'pricePerUnit must be above 0.');
            const body = {
              unit,
              startDate,
              ...(endDate === undefined ? {} : { endDate }),
              tariffInCents: price,
            };
            const tariffId = await addEntry(
              context,
              tariffsPath(home.id),
              tariffsKey(home.id),
              body,
              (status) =>
                `tado refused this tariff${status === 200 ? '' : ` (${status})`} and nothing ` +
                'was saved. Try a whole number for pricePerUnit, and check the dates.',
            );
            return jsonResult(
              {
                homeId: home.id,
                tariffId,
                unit,
                pricePerUnit: price,
                startDate,
                endDate: endDate ?? null,
                undo:
                  tariffId === null
                    ? 'Call get_energy_tariffs to find the new tariffId, then delete_energy_tariff ' +
                      'with it.'
                    : 'Call delete_energy_tariff with tariffId to remove it.',
              },
              { tadoCalls: 1 },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'delete_energy_tariff',
      {
        title: 'Delete energy tariff',
        description:
          `${ABOUT} Deletes one tariff. Ask the user before calling. Answers the deleted tariff ` +
          'as previous: pass it to add_energy_tariff to add it back (with a new tariffId). Costs ' +
          'one tado API call, plus one or two to read the tariffs when they are not cached.',
        inputSchema: z.object({
          homeId: homeIdInput,
          tariffId: z.string().min(1).max(64).describe('The tariffId from get_energy_tariffs.'),
        }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId, tariffId }) =>
        runTool(
          context,
          'delete_energy_tariff',
          async () => {
            const home = resolveHome(context, homeId);
            const safeId = opaqueId(tariffId);
            const { result, entry, reads } = await findEntry(
              (maxAgeMs) => loadTariffs(context, home.id, maxAgeMs),
              safeId,
            );
            if (entry === undefined) return notFound('tariff', 'get_energy_tariffs');
            await deleteEntry(
              context,
              `${tariffsPath(home.id)}/${opaqueId(entry.id)}`,
              tariffsKey(home.id),
            );
            const { asOf, ...stale } = freshness(result);
            return jsonResult(
              {
                homeId: home.id,
                deleted: true,
                previous: shapeTariff(entry),
                previousAsOf: asOf,
                ...stale,
                undo:
                  'Call add_energy_tariff with previous.unit, previous.pricePerUnit, ' +
                  'previous.startDate and previous.endDate (when not null) to add it back.',
              },
              { tadoCalls: reads + 1 },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'get_meter_readings',
      {
        title: 'Get meter readings',
        description:
          `${ABOUT} Lists the meter readings entered for the home, newest first: readingId, ` +
          'date (YYYY-MM-DD) and reading (the number on the meter, in its own unit). Costs at ' +
          'most one tado API call; answers are cached.',
        inputSchema: z.object({
          homeId: homeIdInput,
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('How many readings to return, newest first: 1 to 100, default 20.'),
        }),
        annotations: READ_ONLY,
      },
      ({ homeId, limit }) =>
        runTool(context, 'get_meter_readings', async () => {
          const home = resolveHome(context, homeId);
          const result = await loadReadings(context, home.id);
          const all = [...result.value].sort((a, b) => newestFirst(a.date, b.date));
          const readings = all.slice(0, limit ?? 20).map(shapeReading);
          return jsonResult(
            { homeId: home.id, total: all.length, readings, ...freshness(result) },
            { tadoCalls: result.fromCache ? 0 : 1, count: readings.length },
          );
        }),
    );

    server.registerTool(
      'add_meter_reading',
      {
        title: 'Add meter reading',
        description:
          `${ABOUT} Adds a meter reading: the whole number shown on the gas or electricity ` +
          'meter on a date (today by default). Ask the user before calling. Not idempotent: ' +
          'calling twice adds two readings. Answers the new readingId when tado sends one; ' +
          'undo with delete_meter_reading. Costs one tado API call.',
        inputSchema: z.object({
          homeId: homeIdInput,
          reading: z
            .number()
            .int()
            .min(0)
            .max(MAX_READING)
            .describe('The meter reading as a whole number, in the meter’s own unit.'),
          date: dateInput(
            "The day of the reading, YYYY-MM-DD in the home's time zone. Defaults to today. " +
              'Not in the future.',
          ).optional(),
        }),
        annotations: WRITE_ADD,
      },
      ({ homeId, reading, date }) =>
        runTool(
          context,
          'add_meter_reading',
          async () => {
            const home = resolveHome(context, homeId);
            const today = todayIn(home.timeZone);
            const day = date ?? today;
            checkDate(day, today);
            const readingId = await addEntry(
              context,
              readingsPath(home.id),
              readingsKey(home.id),
              { date: day, reading },
              (status) =>
                `tado refused this meter reading${status === 200 ? '' : ` (${status})`} and ` +
                'nothing was saved. Check the date and the reading.',
            );
            return jsonResult(
              {
                homeId: home.id,
                readingId,
                date: day,
                reading,
                undo:
                  readingId === null
                    ? 'Call get_meter_readings to find the new readingId, then ' +
                      'delete_meter_reading with it.'
                    : 'Call delete_meter_reading with readingId to remove it.',
              },
              { tadoCalls: 1 },
            );
          },
          { write: true },
        ),
    );

    server.registerTool(
      'delete_meter_reading',
      {
        title: 'Delete meter reading',
        description:
          `${ABOUT} Deletes one meter reading. Ask the user before calling. Answers the deleted ` +
          'reading as previous: pass it to add_meter_reading to add it back (with a new ' +
          'readingId). Costs one tado API call, plus one or two to read the readings when they ' +
          'are not cached.',
        inputSchema: z.object({
          homeId: homeIdInput,
          readingId: z.string().min(1).max(64).describe('The readingId from get_meter_readings.'),
        }),
        annotations: WRITE_DESTRUCTIVE,
      },
      ({ homeId, readingId }) =>
        runTool(
          context,
          'delete_meter_reading',
          async () => {
            const home = resolveHome(context, homeId);
            const safeId = opaqueId(readingId);
            const { result, entry, reads } = await findEntry(
              (maxAgeMs) => loadReadings(context, home.id, maxAgeMs),
              safeId,
            );
            if (entry === undefined) return notFound('meter reading', 'get_meter_readings');
            await deleteEntry(
              context,
              `${readingsPath(home.id)}/${opaqueId(entry.id)}`,
              readingsKey(home.id),
            );
            const previous = shapeReading(entry);
            const { asOf, ...stale } = freshness(result);
            return jsonResult(
              {
                homeId: home.id,
                deleted: true,
                previous,
                previousAsOf: asOf,
                ...stale,
                undo:
                  previous.reading !== null && Number.isInteger(previous.reading)
                    ? 'Call add_meter_reading with previous.date and previous.reading to add it back.'
                    : 'previous.reading is not a whole number, so add_meter_reading cannot add it ' +
                      'back exactly; enter it in the tado app instead.',
              },
              { tadoCalls: reads + 1 },
            );
          },
          { write: true },
        ),
    );
  },
};
