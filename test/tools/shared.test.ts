import { describe, expect, it } from 'vitest';
import type { ToolContext } from '../../src/mcp/context.js';
import { TadoSession } from '../../src/tado/session.js';
import { resolveHome } from '../../src/tools/shared.js';

const context = (ids: number[]) =>
  ({
    session: new TadoSession(
      'user@example.com',
      'token',
      ids.map((id) => ({ id, name: `Home ${id}`, timeZone: 'Europe/London' })),
    ),
  }) as unknown as ToolContext;

describe('resolveHome', () => {
  it('defaults to the only home and checks a named one belongs to the account', () => {
    expect(resolveHome(context([1]), undefined).id).toBe(1);
    expect(resolveHome(context([1, 2]), 2).id).toBe(2);
    expect(() => resolveHome(context([1, 2]), undefined)).toThrow(/homeId/);
    expect(() => resolveHome(context([1]), 9)).toThrow(/No such home/);
  });
});
