import { describe, expect, it } from 'vitest';
import { HOME_ID } from '../fakeTado.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const ROOMS_KEY = `hops /homes/${HOME_ID}/rooms`;
const ROOMS = [
  {
    id: 1,
    name: 'Living Room',
    sensorDataPoints: { insideTemperature: { value: 19.87 }, humidity: { percentage: 53 } },
    setting: { power: 'ON', temperature: { value: 20.5 } },
    manualControlTermination: null,
    boostMode: null,
    heatingPower: { percentage: 37 },
    connection: { state: 'CONNECTED' },
    openWindow: null,
  },
  {
    id: 2,
    name: 'Bedroom',
    sensorDataPoints: null,
    setting: { power: 'OFF', temperature: null },
    manualControlTermination: { type: 'MANUAL' },
    boostMode: null,
    heatingPower: { percentage: 0 },
    connection: { state: 'CONNECTED' },
    openWindow: { activated: true, expiryInSeconds: 600 },
  },
];
const MANUAL_1 = `/homes/${HOME_ID}/rooms/1/manualControl`;

async function setup() {
  const t = await connect();
  t.tado.state.fixtures.set(ROOMS_KEY, ROOMS);
  return t;
}

type Answer = Record<string, unknown> & { previous: unknown };
type Result = Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['call']>>;
const answer = (result: Result) => {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Answer;
};
const errorText = (result: Result) => {
  expect(result.isError).toBe(true);
  return (result.content as { text: string }[])[0]?.text ?? '';
};

describe('write tools are announced as writes', () => {
  it('has the right annotations', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of [
      'set_room_temperature',
      'resume_schedule',
      'set_open_window',
      'boost_heating',
    ]) {
      expect(byName.get(name)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    expect(byName.get('turn_off_heating')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe('set_room_temperature', () => {
  it('sets a temperature until the next schedule change and returns the previous state', async () => {
    const { call, tado, lines } = await setup();
    const result = answer(
      await call('set_room_temperature', { roomId: 1, temperatureCelsius: 21.46 }),
    );
    expect(tado.state.writes).toEqual([
      {
        method: 'POST',
        host: 'hops',
        path: MANUAL_1,
        body: {
          setting: { power: 'ON', isBoost: false, temperature: { value: 21.5 } },
          termination: { type: 'NEXT_TIME_BLOCK' },
        },
      },
    ]);
    expect(result.set).toEqual({ power: 'ON', targetCelsius: 21.5, until: 'next_schedule_change' });
    expect(result.previous).toMatchObject({
      roomId: 1,
      mode: 'schedule',
      setting: { targetCelsius: 20.5 },
    });
    expect(tado.state.apiCalls).toBe(2);
    expectNoSecrets(lines, ['21.5', '20.5', '19.87']);
    expect(audits(lines).at(-1)).toMatchObject({ tool: 'set_room_temperature', outcome: 'ok' });
  });

  it('forgets cached room state so the next read asks tado', async () => {
    const { call, tado } = await setup();
    await call('get_room_state', {});
    expect(tado.state.apiCalls).toBe(1);
    await call('set_room_temperature', { roomId: 1, temperatureCelsius: 21 });
    expect(tado.state.apiCalls).toBe(3); // previous state is read fresh, then the write
    await call('get_room_state', {});
    expect(tado.state.apiCalls).toBe(4);
  });

  it('undoes a change made in the tado app since the last read', async () => {
    const { call, tado } = await setup();
    await call('get_room_state', {});
    tado.state.fixtures.set(ROOMS_KEY, [
      {
        ...ROOMS[0],
        setting: { power: 'OFF', temperature: null },
        manualControlTermination: { type: 'MANUAL' },
      },
    ]);
    const result = answer(
      await call('set_room_temperature', { roomId: 1, temperatureCelsius: 21 }),
    );
    expect(result.previous).toMatchObject({ mode: 'manual', setting: { power: 'OFF' } });
    expect(result.undo).toMatch(/off: true and until until_resumed/);
  });

  it('turns a room off on a timer', async () => {
    const { call, tado } = await setup();
    answer(
      await call('set_room_temperature', {
        roomId: 1,
        off: true,
        until: 'timer',
        durationMinutes: 45,
      }),
    );
    expect(tado.state.writes[0]?.body).toEqual({
      setting: { power: 'OFF' },
      termination: { type: 'TIMER', durationInSeconds: 2700 },
    });
  });

  it('holds until resumed when asked', async () => {
    const { call, tado } = await setup();
    answer(
      await call('set_room_temperature', {
        roomId: 1,
        temperatureCelsius: 18,
        until: 'until_resumed',
      }),
    );
    expect(tado.state.writes[0]?.body).toMatchObject({ termination: { type: 'MANUAL' } });
  });

  it('refuses bad combinations before calling tado', async () => {
    const { call, tado } = await setup();
    for (const args of [
      { roomId: 1 },
      { roomId: 1, off: true, temperatureCelsius: 20 },
      { roomId: 1, temperatureCelsius: 20, until: 'timer' },
      { roomId: 1, temperatureCelsius: 20, durationMinutes: 30 },
    ]) {
      errorText(await call('set_room_temperature', args));
    }
    expect(
      (await call('set_room_temperature', { roomId: 1, temperatureCelsius: 35 })).isError,
    ).toBe(true);
    expect(tado.state.apiCalls).toBe(0);
  });

  it('refuses an unknown room without writing', async () => {
    const { call, tado } = await setup();
    expect(
      errorText(await call('set_room_temperature', { roomId: 9, temperatureCelsius: 20 })),
    ).toMatch(/no such/i);
    expect(tado.state.writes).toEqual([]);
  });

  it('says a failed write may or may not have happened', async () => {
    const { call, tado } = await setup();
    tado.state.fixtures.set(`POST hops ${MANUAL_1}`, new Response('', { status: 503 }));
    expect(
      errorText(await call('set_room_temperature', { roomId: 1, temperatureCelsius: 20 })),
    ).toMatch(/may or may not/);
  });

  it('forgets cached room state after a failed write, which may have landed', async () => {
    const { call, tado } = await setup();
    await call('get_room_state', {});
    tado.state.fixtures.set(`POST hops ${MANUAL_1}`, new Response('', { status: 503 }));
    errorText(await call('set_room_temperature', { roomId: 1, temperatureCelsius: 20 }));
    const calls = tado.state.apiCalls;
    await call('get_room_state', {});
    expect(tado.state.apiCalls).toBe(calls + 1);
  });

  it('keeps cached room state when the quota refused the write before sending', async () => {
    const { call, tado, quota, session } = await setup();
    await call('get_room_state', {});
    quota.record(session.accountKey, 429, new Headers({ ratelimit: '"perday";r=0;t=600' }));
    errorText(await call('set_room_temperature', { roomId: 1, temperatureCelsius: 20 }));
    const state = (await call('get_room_state', {})).structuredContent as Record<string, unknown>;
    expect(state.stale).toBeUndefined();
    expect(tado.state.apiCalls).toBe(1);
  });

  it('undoes to the previous override when the room was already manual', async () => {
    const { call } = await setup();
    const scheduled = answer(
      await call('set_room_temperature', { roomId: 1, temperatureCelsius: 21 }),
    );
    expect(scheduled.undo).toMatch(/^resume_schedule/);

    const t = await setup();
    const manual = answer(
      await t.call('set_room_temperature', { roomId: 2, temperatureCelsius: 21 }),
    );
    expect(manual.undo).toMatch(/set_room_temperature with off: true and until until_resumed/);
  });

  it('undoes a timed override with its remaining minutes', async () => {
    const t = await connect();
    t.tado.state.fixtures.set(ROOMS_KEY, [
      {
        ...ROOMS[0],
        setting: { power: 'ON', temperature: { value: 22.5 } },
        manualControlTermination: { type: 'TIMER', remainingTimeInSeconds: 1190 },
      },
    ]);
    const result = answer(
      await t.call('set_room_temperature', { roomId: 1, temperatureCelsius: 18 }),
    );
    expect(result.undo).toMatch(
      /temperatureCelsius 22.5, until timer and durationMinutes 20 puts it back/,
    );
  });

  it('reports a tado refusal', async () => {
    const { call, tado } = await setup();
    tado.state.fixtures.set(`POST hops ${MANUAL_1}`, new Response('{}', { status: 422 }));
    expect(
      errorText(await call('set_room_temperature', { roomId: 1, temperatureCelsius: 20 })),
    ).toMatch(/refused this change/);
  });

  it('refuses while the quota is used up', async () => {
    const { call, tado, quota, session } = await setup();
    quota.record(session.accountKey, 429, new Headers({ ratelimit: '"perday";r=0;t=600' }));
    expect(
      errorText(await call('set_room_temperature', { roomId: 1, temperatureCelsius: 20 })),
    ).toMatch(/quota/);
    expect(tado.state.writes).toEqual([]);
  });
});

describe('resume_schedule', () => {
  it('resumes one room', async () => {
    const { call, tado } = await setup();
    const result = answer(await call('resume_schedule', { roomId: 2 }));
    expect(tado.state.writes).toEqual([
      {
        method: 'DELETE',
        host: 'hops',
        path: `/homes/${HOME_ID}/rooms/2/manualControl`,
        body: undefined,
      },
    ]);
    expect(result.previous).toEqual([expect.objectContaining({ roomId: 2, mode: 'manual' })]);
  });

  it('resumes the whole home', async () => {
    const { call, tado } = await setup();
    const result = answer(await call('resume_schedule', {}));
    expect(tado.state.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /homes/${HOME_ID}/quickActions/resumeSchedule`,
    ]);
    expect(result.allRooms).toBe(true);
    expect(result.previous).toHaveLength(2);
  });
});

describe('set_open_window', () => {
  /** Rooms whose open window mode follows the writes made so far, as tado's would. */
  function followWrites(tado: Awaited<ReturnType<typeof setup>>['tado']) {
    tado.state.fixtures.set(ROOMS_KEY, () =>
      ROOMS.map((room) => {
        const last = tado.state.writes.findLast((w) =>
          w.path.endsWith(`/rooms/${room.id}/openWindow`),
        );
        if (last === undefined) return room;
        return { ...room, openWindow: last.method === 'POST' ? { activated: true } : null };
      }),
    );
  }

  it('ends open window mode and confirms it from the room', async () => {
    const { call, tado, lines } = await setup();
    followWrites(tado);
    const result = answer(await call('set_open_window', { roomId: 2, active: false }));
    expect(tado.state.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `DELETE /homes/${HOME_ID}/rooms/2/openWindow`,
    ]);
    expect(result).toMatchObject({ openWindow: false, verified: true, previousOpenWindow: true });
    expect(tado.state.apiCalls).toBe(3);
    expect(audits(lines).at(-1)).toMatchObject({ details: { tadoCalls: 3, verified: true } });
    expectNoSecrets(lines);
    // The read-back is the fresh state: the next read costs nothing.
    await call('get_room_state', { roomId: 2 });
    expect(tado.state.apiCalls).toBe(3);
  });

  it('turns open window mode on when tado has detected one', async () => {
    const { call, tado } = await setup();
    followWrites(tado);
    const result = answer(await call('set_open_window', { roomId: 1, active: true }));
    expect(result).toMatchObject({ openWindow: true, verified: true, previousOpenWindow: false });
  });

  it('says when tado accepts turning it on but nothing changes', async () => {
    const { call, tado } = await setup();
    const text = errorText(await call('set_open_window', { roomId: 1, active: true }));
    expect(text).toMatch(/did not turn on/);
    expect(tado.state.writes).toHaveLength(1);
  });

  it('answers unverified when the room cannot be read back', async () => {
    const { call, tado } = await setup();
    let reads = 0;
    tado.state.fixtures.set(ROOMS_KEY, () =>
      ++reads === 1 ? ROOMS : new Response('{}', { status: 503 }),
    );
    const result = answer(await call('set_open_window', { roomId: 2, active: false }));
    expect(result).toMatchObject({ openWindow: false, verified: false });
    expect(result.note).toMatch(/read back/);
  });

  it('explains that tado must detect an open window first', async () => {
    const { call, tado } = await setup();
    tado.state.fixtures.set(
      `POST hops /homes/${HOME_ID}/rooms/1/openWindow`,
      new Response('{}', { status: 422 }),
    );
    expect(errorText(await call('set_open_window', { roomId: 1, active: true }))).toMatch(
      /detects/,
    );
  });
});

describe('home-wide quick actions', () => {
  it('boosts every room', async () => {
    const { call, tado } = await setup();
    const result = answer(await call('boost_heating', {}));
    expect(tado.state.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /homes/${HOME_ID}/quickActions/boost`,
    ]);
    expect(result).toMatchObject({ boosted: true, minutes: 30 });
  });

  it.each(['boost_heating', 'turn_off_heating'])(
    '%s says how to put back the manual overrides it replaces',
    async (tool) => {
      const { call, tado } = await setup();
      tado.state.fixtures.set(ROOMS_KEY, [
        ...ROOMS,
        {
          ...ROOMS[0],
          id: 3,
          setting: { power: 'ON', temperature: { value: 22.5 } },
          manualControlTermination: { type: 'TIMER', remainingTimeInSeconds: 1190 },
        },
        { ...ROOMS[0], id: 4, manualControlTermination: { type: 'SOMETHING_NEW' } },
      ]);
      const { undo } = answer(await call(tool, {}));
      expect(undo).toMatch(/^resume_schedule without roomId/);
      expect(undo).toContain(
        'set_room_temperature with roomId 2, off: true and until until_resumed; ' +
          'set_room_temperature with roomId 3, temperatureCelsius 22.5, until timer and ' +
          'durationMinutes 20; roomId 4 had a manual override',
      );
      expect(undo).not.toContain('roomId 1');
    },
  );

  it.each(['boost_heating', 'turn_off_heating'])(
    '%s only needs resume_schedule when every room was on its schedule',
    async (tool) => {
      const { call, tado } = await setup();
      tado.state.fixtures.set(ROOMS_KEY, [ROOMS[0]]);
      const { undo } = answer(await call(tool, {}));
      expect(undo).toMatch(/^resume_schedule without roomId[^.]*\.$/);
    },
  );

  it('turns everything off', async () => {
    const { call, tado, lines } = await setup();
    const result = answer(await call('turn_off_heating', {}));
    expect(tado.state.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST /homes/${HOME_ID}/quickActions/allOff`,
    ]);
    expect(result.previous).toHaveLength(2);
    expectNoSecrets(lines, ['20.5', '19.87']);
  });
});
