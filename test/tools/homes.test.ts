import { describe, expect, it } from 'vitest';
import { connect, expectNoSecrets, HOME } from './harness.js';

describe('list_homes', () => {
  it('lists the homes recorded at sign-in without calling tado', async () => {
    const { call, tado, lines } = await connect();
    const result = await call('list_homes');
    expect(result.structuredContent).toEqual({
      homes: [{ homeId: HOME.id, name: HOME.name, timeZone: 'Europe/London' }],
    });
    expect(tado.state.apiCalls).toBe(0);
    expectNoSecrets(lines);
  });

  it('read tools are registered read-only, write tools as writes', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const reads = /^(get|list)_/.test(tool.name);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(reads);
      expect(tool.name, tool.name).not.toMatch(/tado/);
    }
  });
});

describe('get_api_usage', () => {
  it('says the quota is unknown before any tado call', async () => {
    const { call } = await connect();
    expect((await call('get_api_usage')).structuredContent).toMatchObject({ known: false });
  });
});
