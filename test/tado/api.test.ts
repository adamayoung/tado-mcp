import { describe, expect, it } from 'vitest';
import { opaqueId, TadoApi } from '../../src/tado/api.js';
import { isTadoError } from '../../src/tado/errors.js';
import { QuotaTracker } from '../../src/tado/quota.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeTado, HOME_ID } from '../fakeTado.js';

const TOKEN = 'tado-access-test';

function setup() {
  const tado = fakeTado();
  tado.state.validAccessTokens.add(TOKEN);
  const lines: string[] = [];
  const quota = new QuotaTracker();
  const api = new TadoApi({
    fetch: tado.fetch,
    accessToken: TOKEN,
    account: 'acct',
    quota,
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
  });
  return { tado, api, lines, quota };
}

const MANUAL = `/homes/${HOME_ID}/rooms/1/manualControl`;

describe('TadoApi.send', () => {
  it('sends a JSON body and answers undefined for 204', async () => {
    const { tado, api, lines, quota } = setup();
    const body = { setting: { power: 'ON', temperature: { value: 21.5 } } };
    await expect(
      api.send('POST', 'hops', `homes/${HOME_ID}/rooms/1/manualControl`, body),
    ).resolves.toBe(undefined);
    expect(tado.state.writes).toEqual([{ method: 'POST', host: 'hops', path: MANUAL, body }]);
    expect(quota.get('acct')?.remaining).toBe(18_999);
    // The body (a temperature) never reaches the log.
    expect(lines.join('\n')).not.toContain('21.5');
  });

  it('sends no body for DELETE', async () => {
    const { tado, api } = setup();
    await api.send('DELETE', 'hops', `homes/${HOME_ID}/rooms/1/manualControl`);
    expect(tado.state.writes).toEqual([
      { method: 'DELETE', host: 'hops', path: MANUAL, body: undefined },
    ]);
  });

  it('parses a JSON answer', async () => {
    const { tado, api } = setup();
    tado.state.fixtures.set(`POST hops ${MANUAL}`, { ok: true });
    await expect(
      api.send('POST', 'hops', `homes/${HOME_ID}/rooms/1/manualControl`, {}),
    ).resolves.toEqual({
      ok: true,
    });
  });

  it('maps a 422 to rejected with the status', async () => {
    const { tado, api } = setup();
    tado.state.fixtures.set(
      `DELETE my /api/v2/homes/${HOME_ID}/presenceLock`,
      new Response('{}', { status: 422 }),
    );
    const error: unknown = await api
      .send('DELETE', 'my', `homes/${HOME_ID}/presenceLock`)
      .catch((e: unknown) => e);
    expect(isTadoError(error, 'rejected')).toBe(true);
    expect(isTadoError(error) && error.status).toBe(422);
  });

  it('refuses writes while the quota is used up', async () => {
    const { tado, api, quota } = setup();
    quota.record('acct', 429, new Headers({ ratelimit: '"perday";r=0;t=600' }));
    const error: unknown = await api
      .send('POST', 'hops', `homes/${HOME_ID}/quickActions/boost`)
      .catch((e: unknown) => e);
    expect(isTadoError(error, 'rate_limited')).toBe(true);
    expect(tado.state.writes).toEqual([]);
  });

  it('still treats an empty GET answer as unexpected', async () => {
    const { tado, api } = setup();
    tado.state.fixtures.set(`hops /homes/${HOME_ID}/rooms`, new Response('', { status: 200 }));
    const error: unknown = await api.get('hops', `homes/${HOME_ID}/rooms`).catch((e: unknown) => e);
    expect(isTadoError(error, 'upstream')).toBe(true);
  });
});

describe('opaqueId', () => {
  it('accepts UUIDs and numeric strings', () => {
    expect(opaqueId('0b7c1a2e-1d2f-4c3b-9a8e-123456789abc')).toBe(
      '0b7c1a2e-1d2f-4c3b-9a8e-123456789abc',
    );
    expect(opaqueId('42')).toBe('42');
  });

  it('refuses anything that could change the path', () => {
    for (const bad of ['', '../x', 'a/b', 'a?b', 'a b', '%2e', 'a'.repeat(65), 'ä']) {
      let caught: unknown;
      try {
        opaqueId(bad);
      } catch (error) {
        caught = error;
      }
      expect(isTadoError(caught, 'invalid'), bad).toBe(true);
    }
  });
});
