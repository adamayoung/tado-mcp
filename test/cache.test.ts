import { describe, expect, it } from 'vitest';
import { lifetimeFor, TadoCache } from '../src/tado/cache.js';
import { TadoError } from '../src/tado/errors.js';

function setup() {
  const clock = { now: 1_000_000 };
  const cache = new TadoCache({ now: () => clock.now, maxEntries: 3 });
  let loads = 0;
  const load =
    (value = 'v') =>
    () => {
      loads += 1;
      return Promise.resolve(`${value}${loads}`);
    };
  const get = (key = 'k', loader = load(), dailyLimit: number | undefined = 100) =>
    cache.get({ account: 'a', kind: 'roomState', key, dailyLimit, load: loader });
  return { clock, cache, get, loads: () => loads, load };
}

describe('TadoCache', () => {
  it('serves from cache within the lifetime, then reloads', async () => {
    const { clock, get, loads } = setup();
    expect(await get()).toMatchObject({ value: 'v1', fromCache: false, stale: false });
    clock.now += 14 * 60_000;
    expect(await get()).toMatchObject({ value: 'v1', fromCache: true, asOf: 1_000_000 });
    clock.now += 2 * 60_000;
    expect(await get()).toMatchObject({ value: 'v2', fromCache: false });
    expect(loads()).toBe(2);
  });

  it('uses shorter lifetimes on a tado subscription', () => {
    expect(lifetimeFor('roomState', 100)).toBe(15 * 60_000);
    expect(lifetimeFor('roomState', undefined)).toBe(15 * 60_000);
    expect(lifetimeFor('roomState', 20_000)).toBe(2 * 60_000);
  });

  it('shares one load between concurrent requests', async () => {
    const { get, loads } = setup();
    const [a, b] = await Promise.all([get(), get()]);
    expect(a.value).toBe('v1');
    expect(b.value).toBe('v1');
    expect(loads()).toBe(1);
  });

  it('serves a stale entry when the quota is used up, and fails without one', async () => {
    const { clock, get } = setup();
    await get();
    clock.now += 60 * 60_000;
    const quota = () => Promise.reject(new TadoError('rate_limited', 'quota'));
    expect(await get('k', quota)).toMatchObject({ value: 'v1', stale: true, fromCache: true });
    await expect(get('other', quota)).rejects.toThrow('quota');
    await expect(get('k', () => Promise.reject(new TadoError('upstream', 'down')))).rejects.toThrow(
      'down',
    );
  });

  it('keeps accounts apart, evicts the oldest and can invalidate', async () => {
    const { cache, get, loads } = setup();
    await get('1');
    await get('2');
    await get('3');
    await get('4'); // evicts '1'
    await get('1');
    expect(loads()).toBe(5);
    cache.invalidate('a', 'roomState', '4');
    await get('4');
    expect(loads()).toBe(6);
    const other = await cache.get({
      account: 'b',
      kind: 'roomState',
      key: '4',
      dailyLimit: 100,
      load: () => Promise.resolve('b'),
    });
    expect(other.value).toBe('b');
  });

  it('does not cache a load that was in flight when the entry was invalidated', async () => {
    const { cache, get } = setup();
    let release: (value: string) => void = () => undefined;
    const slow = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });
    const before = get('k', slow);
    // A write lands while the read is still waiting on tado.
    cache.invalidate('a', 'roomState', 'k');
    release('old');
    expect((await before).value).toBe('old');
    // The next read asks tado again rather than serving the pre-write answer.
    expect(await get('k', () => Promise.resolve('new'))).toMatchObject({
      value: 'new',
      fromCache: false,
    });
  });

  it('starts a fresh load after an invalidation instead of joining the old one', async () => {
    const { cache, get } = setup();
    let release: (value: string) => void = () => undefined;
    const before = get(
      'k',
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    cache.invalidate('a', 'roomState');
    const after = get('k', () => Promise.resolve('new'));
    release('old');
    expect((await before).value).toBe('old');
    expect((await after).value).toBe('new');
    expect(await get('k')).toMatchObject({ value: 'new', fromCache: true });
  });
});
