import assert from 'node:assert/strict';
import { test } from 'node:test';
import { create } from '../engine.ts';
import { createEngine } from '../index.ts';
import { states } from '../kinds/states.ts';
import {
  at,
  booleanExpression,
  count,
  difference,
  duration,
  energy,
  kabola,
  logic,
  measure,
  numberExpression,
  play,
  POWER,
  randomizer,
  signal,
  sum as sumOf,
  timeSince,
  uuid,
} from './helpers.js';

// A kind that adds any number of inputs, to test the engine apart from the kinds.
const sum = {
  accepts: ['number'],
  check: () => [],
  signature: () => null,
  step(definition, { value: previous }, inputs, ts) {
    const values = Object.values(inputs);
    const value = values.includes(null) ? null : values.reduce((a, b) => a + b, 0);
    return { changes: value === previous ? [] : [{ value, ts }], memory: null };
  },
};
const FORMAT = {
  checkSchema: () => [],
  kinds: new Map([
    ['states', states],
    ['sum', sum],
  ]),
};
const OTHER = { path: 'electrical.solar.279.panelPower', source: 'venus.solar.279' };
const total = (id, ...inputs) => ({
  id,
  name: 'Total',
  kind: 'sum',
  inputs: inputs.map((input, i) => ({ key: `input${i}`, ...input })),
  output: { type: 'number' },
  params: {},
});

test('a chain is calculated in order of dependencies in one call', () => {
  // Listed in the opposite order of the dependencies.
  const engine = create(FORMAT, [
    kabola({ id: uuid(3), input: { computedId: uuid(2) }, minDurationS: 0 }),
    total(uuid(2), { computedId: uuid(1) }, OTHER),
    total(uuid(1), POWER),
  ]);
  const changes = engine.update([measure(0, 150), measure(0, 100, OTHER)], at(0));
  assert.deepEqual(changes, [
    { id: uuid(1), value: 150, ts: at(0), previous: null },
    { id: uuid(2), value: 250, ts: at(0), previous: null },
    { id: uuid(3), value: 'burner', ts: at(0), previous: null },
  ]);

  // The sum is the same, so nothing further down the chain changes.
  assert.deepEqual(engine.update([measure(5, 100), measure(5, 150, OTHER)], at(5)), [
    { id: uuid(1), value: 100, ts: at(5), previous: 150 },
  ]);
});

test('an unchanged computed input still lets a minimum duration pass', () => {
  const engine = create(FORMAT, [
    total(uuid(1), POWER),
    kabola({ id: uuid(2), input: { computedId: uuid(1) } }),
  ]);
  engine.update([measure(0, 0), measure(10, 50), measure(45, 50)], at(45));
  assert.deepEqual(engine.current(), [
    { id: uuid(1), value: 50, ts: at(10) },
    { id: uuid(2), value: 'circulation', ts: at(40) },
  ]);
});

test('time never goes backwards when inputs are behind each other', () => {
  const engine = create(FORMAT, [total(uuid(1), POWER, OTHER)]);
  engine.update([measure(0, 1), measure(0, 2, OTHER), measure(50, 10)], at(50));
  assert.deepEqual(engine.update([measure(45, 20, OTHER)], at(50)), [
    { id: uuid(1), value: 30, ts: at(50), previous: 12 },
  ]);
});

test('repeated, late, unrelated and undated measurements are ignored', () => {
  const engine = createEngine([kabola({ minDurationS: 0 })]);
  play(engine, [[100, 50]]);
  const ignored = [
    measure(100, 500),
    measure(50, 500),
    measure(110, 500, OTHER),
    measure(110, 500, { ...POWER, source: 'other' }),
    { ...POWER, value: 500, ts: '2026-01-01T12:02:00' },
    { ...POWER, value: 500, ts: undefined },
  ];
  assert.deepEqual(engine.update(ignored, at(200)), []);
});

test('a measurement from the future does not block later ones', () => {
  const engine = createEngine([kabola({ minDurationS: 0 })]);
  assert.deepEqual(engine.update([measure(86400, 500)], at(0)), []);
  // A clock that is slightly ahead is normal.
  assert.equal(engine.update([measure(60, 50)], at(0)).length, 1);
  assert.throws(() => engine.update([], 'yesterday'), TypeError);
});

test('timestamps can have any offset, and results are in UTC', () => {
  const engine = createEngine([kabola()]);
  const ts = '2026-01-01T14:00:00.250+02:00';
  assert.deepEqual(engine.update([{ ...POWER, value: 0, ts }], ts), [
    { id: uuid(1), value: 'off', ts: '2026-01-01T12:00:00.250Z', previous: null },
  ]);
});

test('the engine never reads the clock', () => {
  const { now } = Date;
  Date.now = () => assert.fail('Date.now() was called');
  try {
    play(createEngine([kabola()]), [[0, 0]]);
  } finally {
    Date.now = now;
  }
});

const SERIES = [
  [0, 0],
  [10, 50],
  [30, 55],
  [41, 9],
  [50, 300],
  [70, null],
  [80, 198],
  [90, 201],
  [125, 201],
  [130, 0],
  [170, 0],
];

test('a restart at any point gives the same result as none', () => {
  const definitions = [kabola(), kabola({ id: uuid(2), hysteresis: 0, minDurationS: 0 })];
  const run = (restart) => {
    let engine = createEngine(definitions);
    const changes = SERIES.flatMap(([seconds, value]) => {
      if (restart) {
        const saved = JSON.parse(JSON.stringify(engine.getState()));
        assert.deepEqual(saved, engine.getState(), 'the state is plain JSON');
        engine = createEngine(definitions, saved);
      }
      return engine.update([measure(seconds, value)], at(seconds));
    });
    return { changes, current: engine.current(), state: engine.getState() };
  };
  assert.deepEqual(run(true), run(false));
  assert.ok(run(false).changes.length > 8);
});

test('a saved state is a copy', () => {
  const engine = createEngine([kabola()]);
  const saved = engine.getState();
  play(engine, [[0, 50]]);
  assert.equal(saved.computed[uuid(1)].value, null);
  play(createEngine([kabola()], saved), [[0, 50]]);
  assert.equal(saved.computed[uuid(1)].value, null);
});

test('only definitions that were changed lose their state', () => {
  const before = createEngine([kabola(), kabola({ id: uuid(2) }), kabola({ id: uuid(3) })]);
  play(before, [[0, 50]]);
  const after = createEngine(
    [kabola(), kabola({ id: uuid(2), hysteresis: 1 }), kabola({ id: uuid(4) })],
    before.getState(),
  );
  assert.deepEqual(after.current(), [
    { id: uuid(1), value: 'circulation', ts: at(0) },
    { id: uuid(2), value: null, ts: null },
    { id: uuid(4), value: null, ts: null },
  ]);
});

test('new names and another order of properties are not changes', () => {
  const before = createEngine([kabola()]);
  play(before, [[0, 50]]);
  const { hysteresis, minDurationS, thresholds } = kabola().params;
  const renamed = {
    ...kabola(),
    name: 'Heater',
    params: { minDurationS, thresholds, hysteresis },
  };
  renamed.output.states[1].label = 'Circulation';
  assert.equal(createEngine([renamed], before.getState()).current()[0].value, 'circulation');
});

test('a state from an unknown version is not used', () => {
  const before = createEngine([kabola()]);
  play(before, [[0, 50]]);
  const saved = { ...before.getState(), version: 2 };
  assert.equal(createEngine([kabola()], saved).current()[0].value, null);
  assert.equal(createEngine([kabola()], null).current()[0].value, null);
});

test('100 definitions and 1000 measurements take less than 20 ms', () => {
  const signal = (n) => ({ path: `electrical.test.${n}.power`, source: 'test' });
  const definitions = Array.from({ length: 100 }, (_, i) =>
    kabola({ id: uuid(i), input: signal(i) }),
  );
  const measurements = Array.from({ length: 1000 }, (_, i) =>
    measure(i, (i * 37) % 400, signal(i % 100)),
  );
  assertFast(definitions, measurements);
});

/** 20 groups of one of each kind, where each uses the results of others in the group. */
const mixed = (minDurationS) =>
  Array.from({ length: 20 }, (_, group) => {
    const [heater, ok, total, diff, last] = [0, 1, 2, 3, 4].map((i) => group * 5 + i);
    const [a, b] = [signal(`a${group}`), signal(`b${group}`)];
    const heating = { computedId: uuid(heater) };
    return [
      kabola({ id: uuid(heater), input: a, minDurationS }),
      logic(
        ok,
        { heating, b },
        [
          { input: 'heating', op: 'is', value: 'off', not: true },
          { input: 'b', op: 'gt', value: 100 },
        ],
        { minDurationS },
      ),
      sumOf(total, { a, b }),
      difference(diff, { a, b }),
      group % 2
        ? numberExpression(
            last,
            { heating, a, total: { computedId: uuid(total) } },
            'if(heating == "burner", round(a / total * 100, 1), 0)',
          )
        : booleanExpression(
            last,
            { ok: { computedId: uuid(ok) }, diff: { computedId: uuid(diff) } },
            'ok and abs(diff) < 100',
            { minDurationS },
          ),
    ];
  }).flat();
const mixedMeasurements = Array.from({ length: 1000 }, (_, i) =>
  measure(i, i % 91 === 0 ? null : (i * 37) % 400, signal(`${i % 2 ? 'a' : 'b'}${(i >> 1) % 20}`)),
);

test('100 definitions of all kinds and 1000 measurements take less than 20 ms', () => {
  assertFast(mixed(30), mixedMeasurements);
});

test('a restart at any point gives the same result as none, for all kinds', () => {
  const definitions = mixed(60);
  const run = (restart) => {
    let engine = createEngine(definitions);
    const changes = mixedMeasurements.flatMap((measurement) => {
      if (restart) {
        const saved = JSON.parse(JSON.stringify(engine.getState()));
        assert.deepEqual(saved, engine.getState(), 'the state is plain JSON');
        engine = createEngine(definitions, saved);
      }
      return engine.update([measurement], measurement.ts);
    });
    return { changes, current: engine.current(), state: engine.getState() };
  };
  const without = run(false);
  assert.deepEqual(run(true), without);
  assert.equal(new Set(without.changes.map(({ id }) => id)).size, 100);
});

/** 70 of the definitions above, and 30 that depend on time and use their results. */
const withTimed = [
  ...mixed(30).slice(0, 70),
  ...Array.from({ length: 30 }, (_, i) => {
    const id = 100 + i;
    const group = i % 14;
    const period = ['today', 'last24h', 'last7d'][i % 3];
    const heating = { computedId: uuid(group * 5) };
    const ok = { computedId: uuid(group * 5 + 1) };
    switch (i % 4) {
      case 0:
        return duration(id, heating, { stateKey: 'burner', period });
      case 1:
        return count(id, ok, { value: true, period });
      case 2:
        return energy(id, { computedId: uuid(group * 5 + 2) }, { period });
      default:
        return timeSince(id, heating, { stateKey: 'off' });
    }
  }),
];

test('100 definitions where 30 depend on time and 1000 measurements take less than 20 ms', () => {
  assert.equal(withTimed.length, 100);
  // With a full week of history, where hardly any two buckets are the same.
  const engine = createEngine(withTimed, null, { timeZone: 'Europe/Oslo' });
  const random = randomizer(1);
  for (let s = -8 * 86400; s < 0; s += 200) {
    const value = random(400);
    engine.update(
      Array.from({ length: 14 }, (_, i) => [
        measure(s, value, signal(`a${i}`)),
        measure(s, random(400), signal(`b${i}`)),
      ]).flat(),
      at(s),
    );
  }
  assertFast(withTimed, mixedMeasurements, engine.getState(), { timeZone: 'Europe/Oslo' });
});

function assertFast(definitions, measurements, state, options) {
  // The fastest of many runs. The first ones are slower, until the runtime has
  // compiled the code, and other load on the machine should not matter.
  const times = Array.from({ length: 30 }, () => {
    const engine = createEngine(definitions, state, options);
    const start = performance.now();
    const changes = engine.update(measurements, at(1000));
    const time = performance.now() - start;
    assert.ok(changes.length >= 100);
    return time;
  });
  assert.ok(Math.min(...times) < 20, `took ${times.map((time) => time.toFixed(1))} ms`);
}
