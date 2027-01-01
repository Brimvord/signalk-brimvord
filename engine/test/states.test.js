import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import { at, kabola, measure, play, uuid } from './helpers.js';

const KABOLA_SERIES = [
  [0, 4], // first value: off at once
  [10, 60], // circulation from here
  [20, 65],
  [40, 62], // has lasted 30 s
  [60, 450], // burner from here
  [80, 460],
  [100, 455], // has lasted since 60, so it took effect at 90
  [120, 198], // within the hysteresis of 200
  [130, 120], // circulation from here
  [165, 70], // took effect at 160
  [180, 7], // within the hysteresis of 10
  [200, 3], // off from here
  [230, 3],
];
const KABOLA_CHANGES = [
  [0, 'off', null],
  [40, 'circulation', 'off'],
  [90, 'burner', 'circulation'],
  [160, 'circulation', 'burner'],
  [230, 'off', 'circulation'],
];

test('Kabola: the right state at the right time', () => {
  assert.deepEqual(play(createEngine([kabola()]), KABOLA_SERIES), KABOLA_CHANGES);
});

test('the result does not depend on how the measurements are split or ordered', () => {
  const single = createEngine([kabola()]);
  assert.deepEqual(
    KABOLA_SERIES.flatMap((measurement) => play(single, [measurement])),
    KABOLA_CHANGES,
  );
  assert.deepEqual(play(createEngine([kabola()]), KABOLA_SERIES.toReversed()), KABOLA_CHANGES);
});

test('a threshold belongs to the state above it', () => {
  for (const [value, state] of [
    [-5, 'off'],
    [9.99, 'off'],
    [10, 'circulation'],
    [199.99, 'circulation'],
    [200, 'burner'],
  ]) {
    assert.deepEqual(play(createEngine([kabola()]), [[0, value]]), [[0, state, null]]);
  }
});

test('hysteresis prevents flapping around a threshold', () => {
  const series = [
    [0, 11],
    [1, 9],
    [2, 10],
    [3, 5], // the limit itself is not below the limit
    [4, 11],
    [5, 4.9],
    [6, 9.9],
    [7, 10],
  ];
  assert.deepEqual(play(createEngine([kabola({ minDurationS: 0 })]), series), [
    [0, 'circulation', null],
    [5, 'off', 'circulation'],
    [7, 'circulation', 'off'],
  ]);
});

test('minimum duration: a short peak is dropped, a long one is not', () => {
  const short = [
    [0, 0],
    [10, 50],
    [39, 50],
    [39.9, 0],
    [60, 0],
  ];
  assert.deepEqual(play(createEngine([kabola()]), short), [[0, 'off', null]]);

  const long = [
    [0, 0],
    [10, 50],
    [40, 0], // the peak lasted exactly 30 s
    [60, 0],
    [70, 0],
  ];
  assert.deepEqual(play(createEngine([kabola()]), long), [
    [0, 'off', null],
    [40, 'circulation', 'off'],
    [70, 'off', 'circulation'],
  ]);
});

test('minimum duration starts again when another state is wanted', () => {
  const series = [
    [0, 0],
    [10, 50],
    [30, 300],
    [59, 300],
    [61, 300],
  ];
  assert.deepEqual(play(createEngine([kabola()]), series), [
    [0, 'off', null],
    [60, 'burner', 'off'],
  ]);
});

test('a minimum duration without new measurements is only assumed to pass', () => {
  const engine = createEngine([kabola()]);
  play(engine, [
    [0, 0],
    [10, 50],
  ]);
  // Without a new measurement it is only assumed that the value lasted: the next one
  // can still be the end of the peak.
  const assumed = { id: uuid(1), ts: at(40), previous: 'off', projected: true };
  assert.deepEqual(engine.update([], at(3600)), [{ ...assumed, value: 'circulation' }]);
  assert.deepEqual(engine.update([measure(20, 0)], at(3600)), [{ ...assumed, value: 'off' }]);
  assert.deepEqual(engine.current(), [{ id: uuid(1), value: 'off', ts: at(0) }]);
});

test('large jumps pass several states in one step', () => {
  const series = [
    [0, 0],
    [10, 500],
    [20, 0],
  ];
  assert.deepEqual(play(createEngine([kabola({ minDurationS: 0 })]), series), [
    [0, 'off', null],
    [10, 'burner', 'off'],
    [20, 'off', 'burner'],
  ]);
});

test('an unknown value gives null, and the next value gives a state at once', () => {
  for (const invalid of [null, undefined, NaN, Infinity, '50', true, { watts: 50 }]) {
    const series = [
      [0, 50],
      [10, 300],
      [20, invalid], // also drops the pending change
      [30, invalid],
      [50, 7], // no hysteresis: there is no state to leave
    ];
    assert.deepEqual(play(createEngine([kabola()]), series), [
      [0, 'circulation', null],
      [20, null, 'circulation'],
      [50, 'off', null],
    ]);
  }
  assert.deepEqual(play(createEngine([kabola()]), [[0, null]]), []);
});
