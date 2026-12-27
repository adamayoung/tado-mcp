import { inject } from 'vitest';
import type { FakeReset, FakeSet, FakeState } from '../fake/protocol.js';

async function control(path: string, body?: object): Promise<FakeState> {
  const res = await fetch(`${inject('fakeUrl')}${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  return (await res.json()) as FakeState;
}

/** The fake tado behind the server under test. */
export const fake = {
  reset: (options: FakeReset = {}) => control('/reset', options),
  set: (changes: FakeSet) => control('/set', changes),
  read: () => control('/'),
};
