import { describe, expect, it } from 'vitest';
import { parseRateLimit, QuotaTracker } from '../src/tado/quota.js';

const headers = (values: Record<string, string>) => new Headers(values);

describe('parseRateLimit', () => {
  it("reads tado's policy and remaining headers", () => {
    expect(
      parseRateLimit(
        headers({
          'ratelimit-policy': '"perday";q=20000;w=86400',
          ratelimit: '"perday";r=17833',
        }),
      ),
    ).toEqual({ limit: 20_000, windowSeconds: 86_400, remaining: 17_833 });
    expect(parseRateLimit(headers({ ratelimit: '"perday";r=0;t=7082' }))).toEqual({
      remaining: 0,
      refillSeconds: 7082,
    });
    expect(parseRateLimit(headers({}))).toEqual({});
  });
});

describe('QuotaTracker', () => {
  it('keeps the latest numbers per account and counts our calls', () => {
    const clock = { now: 1_000_000 };
    const quota = new QuotaTracker({ now: () => clock.now });
    quota.record(
      'a',
      200,
      headers({ 'ratelimit-policy': '"perday";q=100;w=86400', ratelimit: '"perday";r=50' }),
    );
    quota.record('a', 200, headers({ ratelimit: '"perday";r=49' }));
    expect(quota.get('a')).toMatchObject({ limit: 100, remaining: 49, callsSinceStart: 2 });
    expect(quota.get('b')).toBeUndefined();
    expect(quota.blockedForSeconds('a')).toBe(0);
  });

  it('blocks until the refill time after a 429 or zero remaining', () => {
    const clock = { now: 1_000_000 };
    const quota = new QuotaTracker({ now: () => clock.now });
    quota.record('a', 429, headers({ ratelimit: '"perday";r=0;t=120' }));
    expect(quota.blockedForSeconds('a')).toBe(120);
    clock.now += 60_000;
    expect(quota.blockedForSeconds('a')).toBe(60);
    clock.now += 61_000;
    expect(quota.blockedForSeconds('a')).toBe(0);
    quota.record('b', 429, headers({}));
    expect(quota.blockedForSeconds('b')).toBe(60);
  });
});
