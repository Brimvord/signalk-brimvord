import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import {
  at,
  count,
  duration,
  energy,
  kabola,
  logic,
  measure,
  POWER,
  randomizer,
  START,
  timeSince,
  uuid,
} from './helpers.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const BURNER = 1000;
const IDLE = 50;
const KABOLA = { computedId: uuid(1) };
const heater = kabola({ minDurationS: 0 });
const burner = (params) => ({ stateKey: 'burner', ...params });
/** Uses a measurement for as long as possible, for tests of something else. */
const LONG = { maxGapS: DAY };
const oslo = (definitions, state) => createEngine(definitions, state, { timeZone: 'Europe/Oslo' });

/** A measurement at an RFC 3339 time. */
const power = (ts, value) => ({ ...POWER, value, ts });
const valueOf = (engine, id) => engine.current().find((current) => current.id === uuid(id));
/** Changes of one data point as [seconds after START, value]. */
const only = (changes, id) =>
  changes
    .filter((change) => change.id === uuid(id))
    .map(({ ts, value }) => [(Date.parse(ts) - START) / 1000, value]);

test('duration today starts again at local midnight', () => {
  const engine = oslo([heater, duration(2, KABOLA, burner({ period: 'today', ...LONG }))]);
  // 23:00 in Oslo is 22:00 UTC in the winter.
  engine.update([power('2026-01-10T22:00:00Z', BURNER)], '2026-01-10T22:00:00Z');
  engine.update([], '2026-01-10T22:59:30Z');
  assert.equal(valueOf(engine, 2).value, 3570);
  assert.deepEqual(engine.update([], '2026-01-10T23:10:00Z'), [
    {
      id: uuid(2),
      value: 0,
      ts: '2026-01-10T23:00:00.000Z',
      previous: 3570,
      projected: true,
      explanation: { unknownS: 0 },
    },
    {
      id: uuid(2),
      value: 600,
      ts: '2026-01-10T23:10:00.000Z',
      previous: 0,
      projected: true,
      explanation: { unknownS: 0 },
    },
  ]);
});

for (const [name, date, start, hours] of [
  ['begins', '2026-03-29', '2026-03-28T23:00:00Z', 23],
  ['ends', '2026-10-25', '2026-10-24T22:00:00Z', 25],
]) {
  test(`duration today on the day when daylight saving time ${name} (${date})`, () => {
    const engine = oslo([heater, duration(2, KABOLA, burner({ period: 'today', ...LONG }))]);
    const midnight = Date.parse(start);
    const iso = (hour) => new Date(midnight + hour * HOUR * 1000).toISOString();
    engine.update([power(iso(-2), BURNER)], iso(-2));
    const resets = [];
    const values = {};
    for (let hour = -1.5; hour <= hours + 1; hour += 0.5) {
      const measured = hour % 1 === 0 ? [power(iso(hour), BURNER)] : [];
      for (const { value, ts } of engine.update(measured, iso(hour))) {
        if (value === 0) resets.push(ts);
      }
      values[hour] = valueOf(engine, 2).value;
    }
    assert.deepEqual(resets, [iso(0), iso(hours)]);
    assert.equal(values[0.5], HOUR / 2);
    assert.equal(values[hours - 0.5], (hours - 0.5) * HOUR);
    assert.equal(values[hours + 1], HOUR);
  });
}

test('the day follows the time zone, which is UTC when none is given', () => {
  const definitions = [heater, duration(2, KABOLA, burner({ period: 'today', ...LONG }))];
  const value = (options) => {
    const engine = createEngine(definitions, null, options);
    for (const ts of ['2026-06-01T12:00:00Z', '2026-06-01T20:00:00Z']) {
      engine.update([power(ts, BURNER)], ts);
    }
    engine.update([], '2026-06-02T06:00:00Z');
    return valueOf(engine, 2).value / HOUR;
  };
  assert.equal(value(), 6);
  assert.equal(value({ timeZone: 'Europe/Oslo' }), 8);
  assert.equal(value({ timeZone: 'Asia/Kathmandu' }), 11.75);
  assert.equal(value({ timeZone: 'America/New_York' }), 2);
  // Midnight does not exist here on 2024-09-08: the day starts at 01:00, 04:00 UTC.
  const santiago = createEngine(definitions, null, { timeZone: 'America/Santiago' });
  santiago.update([power('2024-09-08T02:00:00Z', BURNER)], '2024-09-08T02:00:00Z');
  santiago.update([], '2024-09-08T10:00:00Z');
  assert.equal(valueOf(santiago, 2).value, 6 * HOUR);

  assert.throws(() => value({ timeZone: 'Europe/Atlantis' }), RangeError);
});

test('last24h and last7d are within 5 minutes of the exact values', () => {
  for (const [period, length, step] of [
    ['last24h', DAY, 400],
    ['last7d', 7 * DAY, 2500],
  ]) {
    const engine = createEngine([
      heater,
      duration(2, KABOLA, burner({ period, outputIntervalS: 0, maxGapS: 2 * step })),
      count(3, KABOLA, burner({ period, outputIntervalS: 0, maxGapS: 2 * step })),
      energy(4, POWER, { period, outputIntervalS: 0, maxGapS: 2 * step }),
    ]);
    const random = randomizer(7);
    const series = [];
    for (let s = 0, i = 0; i < 1000; i++, s += 1 + random(step)) {
      const value = [IDLE, BURNER, BURNER, null][random(4)];
      series.push([s, value]);
      engine.update([measure(s, value)], at(s));
      const from = s - length;
      let on = 0;
      let unknown = Math.max(0, -from);
      let joules = 0;
      let unknownPower = unknown;
      let entered = [0, 0]; // in the shortest and in the longest window it can be
      let known = null;
      for (let n = 0; n < series.length; n++) {
        const [start, was] = series[n];
        if (was !== null) {
          if (was === BURNER && known === IDLE) {
            if (start >= from + 300) entered[0]++;
            if (start > from - 300) entered[1]++;
          }
          known = was;
        }
        const next = series[n + 1];
        if (!next || next[0] <= from) continue;
        const seconds = next[0] - Math.max(start, from);
        if (was === BURNER) on += seconds;
        if (was === null) unknown += seconds;
        if (was === null || next[1] === null) unknownPower += seconds;
        else {
          const slope = (next[1] - was) / (next[0] - start);
          joules += (next[1] - (slope * seconds) / 2) * seconds;
        }
      }
      const near = (id, expected, unknownS, margin) => {
        const current = valueOf(engine, id);
        assert.ok(Math.abs(current.value - expected) <= margin, `${id} at ${s}: ${current.value}`);
        assert.ok(Math.abs(current.explanation.unknownS - unknownS) <= 300, `${id} unknown`);
      };
      near(2, on, unknown, 300);
      near(3, (entered[0] + entered[1]) / 2, unknown, (entered[1] - entered[0]) / 2);
      near(4, joules, unknownPower, 300 * BURNER);
    }
    assert.ok(series.at(-1)[0] > 1.5 * length);
  }
});

test('time_since grows without measurements, and is 0 while the state lasts', () => {
  const engine = createEngine([heater, timeSince(2, KABOLA, burner(LONG))]);
  engine.update([measure(0, IDLE)], at(0));
  engine.update([], at(1000));
  assert.equal(valueOf(engine, 2).value, null, 'never seen');

  assert.deepEqual(only(engine.update([measure(1100, BURNER)], at(1100)), 2), [[1100, 0]]);
  assert.deepEqual(engine.update([], at(2000)), []);
  assert.deepEqual(only(engine.update([measure(2100, IDLE)], at(2100)), 2), []);
  assert.deepEqual(only(engine.update([], at(2160)), 2), [[2160, 60]]);
  assert.deepEqual(only(engine.update([], at(5700)), 2), [[5700, 3600]]);

  // Unknown does not stop the time, but the explanation says it.
  engine.update([measure(6000, null)], at(6000));
  engine.update([], at(6100));
  assert.deepEqual(valueOf(engine, 2).explanation, { unknownS: 100 });
  assert.equal(valueOf(engine, 2).value, 4000);
  // The value at 6100 was assumed, and is now confirmed.
  assert.deepEqual(only(engine.update([measure(6200, BURNER)], at(6200)), 2), [
    [6100, 4000],
    [6200, 0],
  ]);
  assert.deepEqual(valueOf(engine, 2).explanation, { unknownS: 0 });
});

test('count has the changes into the state', () => {
  const engine = createEngine([heater, count(2, KABOLA, burner({ period: 'last24h' }))]);
  const values = [BURNER, IDLE, BURNER, 900, 0, BURNER, null, BURNER, null, IDLE, null, BURNER];
  const changes = engine.update(
    values.map((value, i) => measure(i * 100, value)),
    at(1100),
  );
  // Not the first value, which may have lasted for long, and not when it was the
  // same before and after an unknown time.
  assert.deepEqual(only(changes, 2), [
    [0, 0],
    [200, 1],
    [500, 2],
    [1100, 3],
  ]);
});

test('duration, count and time_since follow true or false', () => {
  const engine = createEngine([
    logic(1, { x: POWER }, [{ input: 'x', op: 'gt', value: 5 }]),
    duration(2, KABOLA, { value: false, period: 'last24h', ...LONG }),
    count(3, KABOLA, { value: true, period: 'last24h', ...LONG }),
    timeSince(4, KABOLA, { value: true, ...LONG }),
  ]);
  engine.update([measure(0, 0), measure(100, 9), measure(300, 0)], at(300));
  engine.update([], at(1000));
  assert.deepEqual(
    [2, 3, 4].map((id) => valueOf(engine, id).value),
    [800, 1, 700],
  );
});

test('1000 W for an hour is 3.6 MJ', () => {
  const engine = createEngine([
    energy(1, POWER, { period: 'today' }),
    energy(2, POWER, { period: 'last7d' }),
  ]);
  for (let s = 0; s <= HOUR; s += 10) engine.update([measure(s, 1000)], at(s));
  assert.equal(valueOf(engine, 1).value, 3.6e6);
  assert.equal(valueOf(engine, 2).value, 3.6e6);
});

test('energy uses the trapezoidal rule, and not gaps longer than maxGapS', () => {
  const total = (params, series) => {
    const engine = createEngine([energy(1, POWER, { period: 'last24h', ...params })]);
    engine.update(
      series.map(([s, value]) => measure(s, value)),
      at(series.at(-1)[0]),
    );
    const { value, explanation } = valueOf(engine, 1);
    return [value, DAY - explanation.unknownS];
  };
  // From 0 to 600 W over buckets of 5 minutes.
  const ramp = [
    [0, 0],
    [600, 600],
  ];
  assert.deepEqual(total({}, ramp), [180000, 600]);
  assert.deepEqual(total({ maxGapS: 599 }, ramp), [0, 0]);
  assert.deepEqual(total({}, [...ramp, [1201, 600], [1301, 600]]), [240000, 700]);
  assert.deepEqual(total({}, [...ramp, [700, null], [800, 600], [900, -600]]), [180000, 700]);
});

test('unknown time is in the explanation, and not in the value', () => {
  const engine = oslo([
    heater,
    duration(2, KABOLA, burner({ period: 'today', ...LONG })),
    count(3, KABOLA, burner({ period: 'today', ...LONG })),
    energy(4, POWER, { period: 'today', ...LONG }),
  ]);
  // From local midnight: one hour before the first measurement, one with the burner,
  // half an hour unknown, and half an hour with the burner.
  const now = '2026-01-10T02:00:00Z';
  const series = [
    ['2026-01-10T00:00:00Z', BURNER],
    ['2026-01-10T01:00:00Z', null],
    ['2026-01-10T01:30:00Z', BURNER],
    [now, BURNER],
  ];
  engine.update(
    series.map(([ts, value]) => power(ts, value)),
    now,
  );
  engine.update([], now);
  assert.deepEqual(
    [2, 3, 4].map((id) => [valueOf(engine, id).value, valueOf(engine, id).explanation]),
    [
      [1.5 * HOUR, { unknownS: 1.5 * HOUR }],
      [0, { unknownS: 1.5 * HOUR }],
      // The hour before the unknown value is not between two known ones.
      [HOUR * 500, { unknownS: 2.5 * HOUR }],
    ],
  );
});

test('time alone gives at most one change per outputIntervalS', () => {
  const times = (params) => {
    const engine = createEngine([
      heater,
      duration(2, KABOLA, burner({ period: 'last24h', ...params })),
    ]);
    const changes = [];
    for (let s = 0; s <= 300; s += 10) {
      // The state changes at 130 and 200, which does not wait for the interval.
      const value = s >= 130 && s < 200 ? IDLE : BURNER;
      changes.push(...engine.update(s % 20 ? [] : [measure(s, value)], at(s)));
      changes.push(...engine.update([], at(s)));
    }
    return only(changes, 2);
  };
  assert.deepEqual(times({}), [
    [0, 0],
    [60, 60],
    [120, 120],
    [140, 140],
    [260, 200],
  ]);
  assert.deepEqual(times({ outputIntervalS: 100 }), [
    [0, 0],
    [100, 100],
    [140, 140],
    [300, 240],
  ]);
});

test('measurements also move the values that depend on other signals', () => {
  const engine = createEngine([heater, timeSince(2, KABOLA, burner())]);
  engine.update([measure(0, BURNER), measure(10, IDLE)], at(10));
  const other = { path: 'other', source: 'other' };
  // They were made long before `now`, so that is not how far the time has come.
  assert.deepEqual(only(engine.update([measure(100, 1, other)], at(9000)), 2), [[100, 90]]);
});

test('logic can use time_since, and duration the result of that', () => {
  const engine = createEngine([
    duration(4, { computedId: uuid(3) }, { value: true, period: 'last24h' }),
    logic(3, { since: { computedId: uuid(2) } }, [{ input: 'since', op: 'gte', value: 600 }]),
    timeSince(2, KABOLA, burner()),
    heater,
  ]);
  engine.update([measure(0, BURNER), measure(60, IDLE)], at(60));
  const changes = [];
  for (let s = 120; s <= 960; s += 60) {
    changes.push(...engine.update(s === 300 ? [measure(s, IDLE)] : [], at(s)));
  }
  // After 900 the last measurement is too old to say how long ago it was.
  assert.deepEqual(only(changes, 3), [
    [660, true],
    [900, null],
  ]);
  assert.equal(valueOf(engine, 4).value, 240);
  const late = engine.update([measure(970, BURNER)], at(970));
  assert.deepEqual(only(late, 3).at(-1), [970, false]);
});

test('a restart in the middle of a period gives the same as none', () => {
  const definitions = ['today', 'last24h', 'last7d'].flatMap((period, i) => [
    duration(10 + i, KABOLA, burner({ period })),
    count(20 + i, KABOLA, burner({ period })),
    energy(30 + i, POWER, { period }),
  ]);
  const waits = { onDelayS: 900, offDelayS: 0 };
  const conditions = [{ input: 'kabola', op: 'is', value: 'burner', not: true }];
  definitions.push(
    heater,
    timeSince(40, KABOLA, burner()),
    logic(41, { kabola: KABOLA }, conditions, waits),
  );
  const run = (restart) => {
    const random = randomizer(3);
    let engine = oslo(definitions);
    const changes = [];
    for (let s = 0; s < 9 * DAY; s += 1 + random(1500)) {
      if (restart) {
        const saved = JSON.parse(JSON.stringify(engine.getState()));
        assert.deepEqual(saved, engine.getState(), 'the state is plain JSON');
        engine = oslo(definitions, saved);
      }
      const value = [IDLE, BURNER, 812.7, null][random(4)];
      // Some are delayed until after an empty update.
      const late = random(4) * 300;
      changes.push(...engine.update(random(3) ? [measure(s - late, value)] : [], at(s)));
    }
    return { changes, state: engine.getState() };
  };
  const without = run(false);
  assert.ok(without.changes.length > 1000);
  assert.deepEqual(run(true), without);
});

test('only another interval does not start the count again', () => {
  const definition = (params) => duration(2, KABOLA, burner({ period: 'last24h', ...params }));
  const before = createEngine([heater, definition()]);
  before.update([measure(0, BURNER), measure(500, IDLE)], at(500));
  const value = (params) =>
    valueOf(createEngine([heater, definition(params)], before.getState()), 2).value;
  assert.equal(value({ outputIntervalS: 5 }), 500);
  assert.equal(value({ period: 'today' }), null);
});

test('the state of a last7d is less than 50 kB, also when every bucket is different', () => {
  const definitions = [
    duration(2, KABOLA, burner({ period: 'last7d' })),
    count(3, KABOLA, burner({ period: 'last7d' })),
    energy(4, POWER, { period: 'last7d' }),
  ];
  const engine = createEngine([heater, ...definitions]);
  const random = randomizer(1);
  const measurements = [];
  for (let s = 0; s < 8 * DAY; s += 20 + random(100)) {
    const value = random(5) ? -random(20000) - 1 / 3 : random(3) ? BURNER : null;
    measurements.push(measure(s, value));
  }
  engine.update(measurements, at(8 * DAY));
  const { computed } = engine.getState();
  for (const { id, kind } of definitions) {
    const size = JSON.stringify(computed[id]).length;
    assert.ok(size > 10000 && size < 50000, `${kind}: ${size} bytes`);
  }
});

test('too large powers are unknown, and do not destroy the state', () => {
  const engine = createEngine([energy(1, POWER, { period: 'last24h' })]);
  const values = [1, 1e308, 1e308, 1, 1];
  engine.update(
    values.map((value, i) => measure(i * 60, value)),
    at(240),
  );
  engine.update([], at(300));
  assert.ok(Number.isFinite(valueOf(engine, 1).value) || valueOf(engine, 1).value === null);
  assert.deepEqual(JSON.parse(JSON.stringify(engine.getState())), engine.getState());
});

test('the time after maxGapS without a measurement is unknown', () => {
  const definitions = (params) => [
    heater,
    duration(2, KABOLA, burner({ period: 'last24h', ...params })),
    count(3, KABOLA, burner({ period: 'last24h', ...params })),
    timeSince(4, KABOLA, burner(params)),
  ];
  const known = (engine, id) => DAY - valueOf(engine, id).explanation.unknownS;
  for (const [params, gap] of [
    [{}, 600],
    [{ maxGapS: 100 }, 100],
  ]) {
    const engine = createEngine(definitions(params));
    engine.update([measure(0, BURNER)], at(0));
    const changes = engine.update([], at(5000));
    assert.deepEqual(
      [valueOf(engine, 2).value, known(engine, 2), known(engine, 3)],
      [gap, gap, gap],
    );
    assert.deepEqual(only(changes, 4), [[gap, null]]);

    // The same when the next measurement is saved, without any empty update.
    const saved = createEngine(definitions(params));
    for (const target of [engine, saved]) {
      target.update([measure(0, BURNER), measure(5000, IDLE), measure(5060, IDLE)], at(5060));
      assert.deepEqual([valueOf(target, 2).value, known(target, 2)], [gap, gap + 60]);
      assert.equal(known(target, 3), gap + 60);
      const { value, explanation } = valueOf(target, 4);
      assert.deepEqual([value, explanation], [5060 - gap, { unknownS: 5000 - gap }]);
    }
  }
});
