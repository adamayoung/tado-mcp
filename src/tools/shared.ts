import { z } from 'zod';
import type { ToolContext } from '../mcp/context.js';
import type { CacheKind, Cached } from '../tado/cache.js';
import { TadoError } from '../tado/errors.js';
import type { Home } from '../tado/session.js';

/** Input field for tools that act on one home. Optional when the account has only one. */
export const homeIdInput = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('The homeId from list_homes. Can be left out when the account has one home.');

/** Input field for tools that act on one room. */
export const roomIdInput = z
  .number()
  .int()
  .positive()
  .describe('The roomId from list_rooms or get_room_state.');

/** The home a call is about: the one named, or the only one. Refuses homes outside the session. */
export function resolveHome(context: ToolContext, homeId: number | undefined): Home {
  const { homes } = context.session;
  if (homeId === undefined) {
    const [only] = homes;
    if (only !== undefined && homes.length === 1) return only;
    throw new TadoError('invalid', 'This account has more than one home: pass homeId.');
  }
  const home = homes.find((candidate) => candidate.id === homeId);
  if (home === undefined) throw new TadoError('not_found', 'No such home on this account.');
  return home;
}

/** Fetch through the shared cache, with lifetimes scaled to the account's tado quota. */
export function cached<T>(
  context: ToolContext,
  kind: CacheKind,
  key: string,
  load: () => Promise<T>,
  /** Ask tado again when the entry is older than this, even within its lifetime. */
  maxAgeMs?: number,
): Promise<Cached<T>> {
  const account = context.session.accountKey;
  return context.cache.get({
    account,
    kind,
    key,
    dailyLimit: context.quota.get(account)?.limit,
    load,
    ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
  });
}

/**
 * `maxAgeMs` for state a write is about to change: always ask tado. The tado app, geofencing or a
 * valve can change it at any moment, and an undo built from an older copy would put back the wrong
 * thing. When the quota is used up the old entry is still served, but then the write is refused.
 */
export const ASK_TADO_NOW = 0;

/** Freshness fields every result built from tado data carries. */
export function freshness(result: Cached<unknown>): Record<string, unknown> {
  return {
    asOf: new Date(result.asOf).toISOString(),
    ...(result.stale
      ? {
          stale: true,
          staleNote:
            'tado is refusing calls for now (usually the daily API quota), so this is the ' +
            'last data fetched.',
        }
      : {}),
  };
}

/**
 * After a write, forget the cached data it changed, so the next read asks tado. Writes don't
 * refetch themselves: that would spend a call the user may never need.
 */
export function forget(context: ToolContext, ...entries: [kind: CacheKind, key?: string][]): void {
  for (const [kind, key] of entries)
    context.cache.invalidate(context.session.accountKey, kind, key);
}
