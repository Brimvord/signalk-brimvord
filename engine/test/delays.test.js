import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import {
  at,
  booleanExpression,
  kabola,
  logic,
  measure,
  play,
  POWER,
  START,
  uuid,
} from './helpers.js';

const BURNER = 1000;
const IDLE = 50;

/** True when the burner has been off for half an hour. */
const stopped = logic(
  2,
  { kabola: { computedId: uuid(1) } },
  [{ input: 'kabola', op: 'is', value: 'burner', not: true }],
  { onDelayS: 1800, offDelayS: 0 },
);

/** The changes of `stopped` as [seconds, value], with the power every minute. */
function playMinutes(engine, from, to, power) {
  const measurements = [];
  for (let s = from; s <= to; s += 60) measurements.push(measure(s, power));
  return engine
    .update(measurements, at(to))
    .filter(({ id }) => id === uuid(2))
    .map(({ ts, value }) => [(Date.parse(ts) - START) / 1000, value]);
}

test('a delay to true only: the heater has stopped after 30 minutes without the burner', () => {
  const engine = createEngine([kabola({ minDurationS: 0 }), stopped]);
  assert.deepEqual(playMinutes(engine, 0, 600, BURNER), [[0, false]]);
  // A break shorter than the delay is not a stop.
  assert.deepEqual(playMinutes(engine, 660, 2340, IDLE), []);
  assert.deepEqual(playMinutes(engine, 2400, 3000, BURNER), []);
  assert.deepEqual(playMinutes(engine, 3060, 6000, IDLE), [[3060 + 1800, true]]);
  // The burner starts again, and that counts at once.
  assert.deepEqual(playMinutes(engine, 6060, 6120, BURNER), [[6060, false]]);
});

test('each direction without a delay uses minDurationS, and 0 without that', () => {
  const series = [
    [0, 0],
    [10, 9],
    [100, 9],
    [110, 0],
    [200, 0],
  ];
  for (const [delays, on, off] of [
    [{ onDelayS: 20 }, 30, 110],
    [{ offDelayS: 20 }, 10, 130],
    [{ onDelayS: 20, minDurationS: 50 }, 30, 160],
    [{ offDelayS: 0, minDurationS: 50 }, 60, 110],
  ]) {
    for (const definition of [
      logic(1, { x: POWER }, [{ input: 'x', op: 'gt', value: 5 }], delays),
      booleanExpression(1, { x: POWER }, 'x > 5', delays),
    ]) {
      assert.deepEqual(play(createEngine([definition]), series), [
        [0, false, null],
        [on, true, false],
        [off, false, true],
      ]);
    }
  }
});

test('a delay into one state is used instead of minDurationS for that state', () => {
  const engine = createEngine([kabola({ minDurationS: 30, entryDelayS: { off: 300, burner: 0 } })]);
  const changes = play(engine, [
    [0, 50],
    [10, 1000],
    [20, 50],
    [60, 0],
    [360, 0],
    [400, 50],
    [430, 50],
  ]);
  assert.deepEqual(changes, [
    [0, 'circulation', null],
    [10, 'burner', 'circulation'],
    [50, 'circulation', 'burner'],
    [360, 'off', 'circulation'],
    [430, 'circulation', 'off'],
  ]);
});
