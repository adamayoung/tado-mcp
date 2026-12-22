import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import {
  forbidden,
  PHONES,
  phonesBody,
  rateLimited,
  SECRET_PLACE,
  STATE,
  stateBody,
} from './fixtures.js';
import { connect, expectNoSecrets } from './harness.js';

describe('get_presence', () => {
  it('reports presence and phones without locations, cached', async () => {
    const { call, tado, lines } = await connect();
    tado.state.fixtures.set(STATE, stateBody);
    tado.state.fixtures.set(PHONES, phonesBody);
    const result = await call('get_presence');
    expect(result.structuredContent).toMatchObject({
      homeId: HOME_ID,
      presence: 'HOME',
      mode: 'auto',
      phonesAtHome: 1,
      phones: [
        { name: 'Phone A', locationTracking: true, atHome: true },
        { name: 'Phone B', locationTracking: true, atHome: false, locationStale: true },
        { name: 'Tablet', locationTracking: false, atHome: null },
      ],
    });
    const text = JSON.stringify(result);
    for (const leak of ['bearing', 'Distance', SECRET_PLACE, 'iOS', 'radians']) {
      expect(text).not.toContain(leak);
    }
    expect(tado.state.apiCalls).toBe(2);

    await call('get_presence');
    expect(tado.state.apiCalls).toBe(2);
    expectNoSecrets(lines, ['Phone A', 'Phone B', 'HOME"', SECRET_PLACE]);
  });

  it('skips phones when asked, and shows a manual lock', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, { presence: 'AWAY', presenceLocked: true });
    const result = await call('get_presence', { includePhones: false });
    expect(result.structuredContent).toMatchObject({ presence: 'AWAY', mode: 'manual' });
    expect(result.structuredContent).not.toHaveProperty('phones');
    expect(result.structuredContent).not.toHaveProperty('modeNote');
    expect(tado.state.requests).toEqual([`my /api/v2/homes/${HOME_ID}/state`]);
  });

  it('reports a missing presenceLocked (no subscription) as set by hand', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, { presence: 'HOME' });
    const result = await call('get_presence', { includePhones: false });
    expect(result.structuredContent).toMatchObject({
      presence: 'HOME',
      mode: 'manual',
      modeNote: expect.stringMatching(/needs a tado subscription/) as string,
    });
  });

  it('maps tado errors to tool errors', async () => {
    const { call, tado } = await connect();
    tado.state.fixtures.set(STATE, forbidden);
    expect(JSON.stringify((await call('get_presence')).content)).toMatch(/refused access/);

    tado.state.fixtures.set(STATE, stateBody);
    tado.state.fixtures.set(PHONES, rateLimited);
    const limited = await call('get_presence');
    expect(limited.isError).toBe(true);
    expect(JSON.stringify(limited.content)).toMatch(/quota/);
  });
});
