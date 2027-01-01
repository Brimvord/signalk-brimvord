import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import {
  at,
  booleanExpression,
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

const BURNER = 1000;
const IDLE = 50;
const KABOLA = { computedId: uuid(1) };
const NOT_BURNER = [{ input: 'kabola', op: 'is', value: 'burner', not: true }];
const heater = kabola({ minDurationS: 0 });
/** True when the burner has been off for half an hour. */
const stopped = (params) =>
  logic(2, { kabola: KABOLA }, NOT_BURNER, { onDelayS: 1800, offDelayS: 0, ...params });

/** Changes of `stopped` as [seconds, value, projected]. */
const only = (changes) =>
  changes
    .filter(({ id }) => id === uuid(2))
    .map(({ ts, value, projected }) => [(Date.parse(ts) - START) / 1000, value, projected]);
const current = (engine, id = 2) => {
  const { value, ts, projected } = engine.current().find((item) => item.id === uuid(id));
  return [value, ts, projected];
};

/** The burner runs until 600, and then the power is measured every minute until `last`. */
function playUntil(last, params) {
  const engine = createEngine([heater, stopped(params)]);
  const measurements = [measure(0, BURNER), measure(540, BURNER)];
  for (let s = 600; s <= last; s += 60) measurements.push(measure(s, IDLE));
  assert.deepEqual(only(engine.update(measurements, at(last))), [[0, false, undefined]]);
  return engine;
}

test('a delay passes in an empty update', () => {
  const engine = playUntil(2100);
  assert.deepEqual(engine.update([], at(2399)), []);
  assert.deepEqual(engine.update([], at(2405)), [
    {
      id: uuid(2),
      value: true,
      ts: at(2400),
      previous: false,
      explanation: [{ condition: 0, result: true, value: 'circulation' }],
      projected: true,
    },
  ]);
  assert.deepEqual(current(engine), [true, at(2400), true]);
  // It is given once, and lasts when there are no more measurements.
  assert.deepEqual(engine.update([], at(2460)), []);
  assert.deepEqual(engine.update([], at(90000)), []);
  assert.deepEqual(current(engine), [true, at(2400), true]);

  // The next measurement confirms it.
  assert.deepEqual(only(engine.update([measure(2460, IDLE)], at(2460))), [[2400, true, undefined]]);
  assert.deepEqual(current(engine), [true, at(2400), undefined]);
  assert.equal(engine.getState().computed[uuid(2)].projected, undefined);
});

test('with maxGapS a delay passes only when the last measurement is newer', () => {
  const engine = playUntil(1740, { maxGapS: 600 });
  assert.deepEqual(engine.update([], at(2400)), []);
  assert.deepEqual(engine.update([], at(9000)), []);
  assert.deepEqual(current(engine), [false, at(0), undefined]);

  const passed = [[2400, true, true]];
  assert.deepEqual(only(playUntil(1740, { maxGapS: 700 }).update([], at(2400))), passed);
  // It does not depend on how often there are empty updates: the input was known when
  // the delay passed, although it no longer is.
  assert.deepEqual(only(playUntil(2100, { maxGapS: 600 }).update([], at(4000))), passed);
});

test('without maxGapS a delay passes whatever the age of the last measurement', () => {
  assert.deepEqual(only(playUntil(600).update([], at(2400))), [[2400, true, true]]);
  // Also when that is longer than any maxGapS.
  const engine = createEngine([heater, stopped({ onDelayS: 10 * 86400 })]);
  engine.update([measure(0, BURNER), measure(600, IDLE)], at(600));
  assert.deepEqual(only(engine.update([], at(20 * 86400))), [[600 + 10 * 86400, true, true]]);
});

test('delayed measurements take an assumed change back, at the same time', () => {
  const engine = playUntil(2100);
  assert.deepEqual(only(engine.update([], at(2400))), [[2400, true, true]]);

  // The burner ran at 2200. This is before the assumed change, so what comes after
  // is still assumed.
  const changes = engine.update([measure(2200, BURNER)], at(2500));
  assert.deepEqual(only(changes), [[2400, false, true]]);
  assert.deepEqual(current(engine), [false, at(0), undefined]);

  // And it is final when there is a measurement from after it.
  assert.deepEqual(only(engine.update([measure(2460, IDLE)], at(2500))), [
    [2400, false, undefined],
  ]);
  // A new delay counts from then.
  engine.update([measure(4200, IDLE)], at(4200));
  assert.deepEqual(only(engine.update([], at(4260))), [[4260, true, true]]);
});

test('everything that was delayed can come in one call', () => {
  const engine = playUntil(2100);
  engine.update([], at(2400));
  const late = [measure(2200, BURNER), measure(2300, IDLE), measure(2700, IDLE)];
  assert.deepEqual(only(engine.update(late, at(2700))), [[2400, false, undefined]]);
  assert.deepEqual(current(engine), [false, at(0), undefined]);
});

test('"states" and "expression" have assumed changes too', () => {
  const engine = createEngine([
    kabola({ minDurationS: 30, entryDelayS: { off: 300 } }),
    booleanExpression(2, { kabola: KABOLA }, 'kabola == "off"', { onDelayS: 60 }),
  ]);
  engine.update([measure(0, IDLE), measure(10, 0), measure(60, 0)], at(60));
  const changes = engine.update([], at(400));
  assert.deepEqual(
    changes.map(({ id, value, ts, projected }) => [id, value, ts, projected]),
    [
      [uuid(1), 'off', at(310), true],
      [uuid(2), true, at(370), true],
    ],
  );
  // A number has nothing that waits, and a value of a signal says nothing new.
  assert.deepEqual(createEngine([energy(1, POWER, { period: 'today' })]).update([], at(0)), []);
});

test('an update with measurements does not make a delay pass for other inputs', () => {
  const engine = playUntil(2100);
  const other = { path: 'other', source: 'other' };
  assert.deepEqual(engine.update([measure(2400, 1, other)], at(2400)), []);
});

/** What is stored when the last change for the same id and ts applies. */
function store(stored, changes) {
  for (const change of changes) stored.set(`${change.ts} ${change.id}`, change);
  return stored;
}

test('after an outage all that was stored is the same as without one', () => {
  const params = { period: 'last24h' };
  const delays = [
    heater,
    stopped({ onDelayS: 400 }),
    stopped({ onDelayS: 300, offDelayS: 90, maxGapS: 200 }),
  ];
  delays[2].id = uuid(3);
  const timed = [
    duration(4, KABOLA, { stateKey: 'burner', ...params }),
    count(5, KABOLA, { stateKey: 'burner', period: 'today' }),
    timeSince(6, KABOLA, { stateKey: 'burner' }),
    duration(7, { computedId: uuid(2) }, { value: true, ...params }),
  ];
  const exact = timed.map((definition) => ({
    ...definition,
    params: { ...definition.params, outputIntervalS: 0 },
  }));
  for (let seed = 1; seed <= 20; seed++) {
    const random = randomizer(seed);
    const engine = createEngine([...delays, ...timed]);
    const stored = new Map();
    const measurements = [];
    let waiting = [];
    let s = 0;
    for (let i = 0; i < 250; i++) {
      s += 1 + random(random(10) ? 120 : 900);
      waiting.push(measure(s, [IDLE, IDLE, BURNER, null][random(8) % (random(9) ? 3 : 4)]));
      // Empty updates during the outage, and then what was delayed in parts.
      for (let n = random(4); n > 0; n--) store(stored, engine.update([], at(s + random(60))));
      while (waiting.length > 0 && random(5) === 0) {
        const part = waiting.splice(0, 1 + random(15));
        measurements.push(...part);
        store(stored, engine.update(part, at(s)));
      }
    }
    measurements.push(...waiting, measure(s + 1000, IDLE));
    store(stored, engine.update([...waiting, measure(s + 1000, IDLE)], at(s + 1000)));
    waiting = [];

    const changes = [...stored.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1));
    assert.deepEqual(
      changes.filter(({ projected }) => projected),
      [],
      'nothing is left that is only assumed',
    );

    // Delays: the same value at every time.
    const expected = createEngine(delays).update(measurements, at(s + 1000));
    for (const { id } of delays) {
      const transitions = (list) => {
        const values = [...store(new Map(), list).values()].filter((change) => change.id === id);
        return values
          .filter(({ value }, i) => value !== (values[i - 1]?.value ?? null))
          .map(({ ts, value }) => [ts, value]);
      };
      assert.deepEqual(transitions(changes), transitions(expected));
    }

    // Values over time: what the measurements until then give.
    const reference = createEngine([...delays, ...exact]);
    let next = 0;
    for (const { id, ts, value } of changes) {
      if (!timed.some((definition) => definition.id === id)) continue;
      const until = measurements.findIndex((measurement) => measurement.ts > ts);
      const part = measurements.slice(next, until < 0 ? undefined : until);
      next += part.length;
      if (part.length > 0) reference.update(part, ts);
      reference.update([], ts);
      const found = reference.current().find((item) => item.id === id);
      assert.equal(value, found.value, `${id} at ${ts}, seed ${seed}`);
    }
  }
});

test('a week without contact keeps the state small', () => {
  const engine = createEngine([
    heater,
    duration(4, KABOLA, { stateKey: 'burner', period: 'last7d' }),
    energy(5, POWER, { period: 'last7d' }),
  ]);
  const random = randomizer(1);
  const measurements = [];
  for (let s = -8 * 86400; s <= 0; s += 60) {
    measurements.push(measure(s, random(5) ? BURNER + random(1000) / 7 : IDLE));
  }
  engine.update(measurements, at(0));
  for (let s = 60; s <= 7 * 86400; s += 60) engine.update([], at(s));
  const { computed } = engine.getState();
  for (const id of [4, 5]) {
    const { projected } = computed[uuid(id)];
    assert.ok(projected.length > 200 && projected.length < 350, `${projected.length} changes`);
    assert.ok(JSON.stringify(computed[uuid(id)]).length < 50000);
  }
});
