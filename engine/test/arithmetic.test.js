import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import { at, difference, measure, signal, sum, uuid } from './helpers.js';

const [A, B, C] = ['a', 'b', 'c'].map(signal);

const run = (engine, seconds, ...pairs) =>
  engine
    .update(
      pairs.map(([input, value]) => measure(seconds, value, input)),
      at(seconds),
    )
    .map(({ value, previous }) => [value, previous]);

test('sum is unknown until every input is known, and again when one is lost', () => {
  const engine = createEngine([sum(1, { a: A, b: B, c: C })]);
  assert.deepEqual(run(engine, 0, [A, 100], [B, 50]), []);
  assert.deepEqual(engine.current(), [{ id: uuid(1), value: null, ts: null }]);
  assert.deepEqual(run(engine, 1, [C, 25.5]), [[175.5, null]]);
  assert.deepEqual(run(engine, 2, [A, 50], [B, 100]), []); // the same sum
  assert.deepEqual(run(engine, 3, [B, null]), [[null, 175.5]]);
  assert.deepEqual(run(engine, 4, [B, 0]), [[75.5, null]]);
});

test('difference is the first input minus the second', () => {
  const engine = createEngine([difference(1, { warm: A, cold: B })]);
  assert.deepEqual(run(engine, 0, [B, 280]), []);
  assert.deepEqual(run(engine, 1, [A, 300]), [[20, null]]);
  assert.deepEqual(run(engine, 2, [A, 270]), [[-10, 20]]);
  assert.deepEqual(run(engine, 3, [A, null]), [[null, -10]]);
});

test('a number that is too large is unknown', () => {
  const engine = createEngine([sum(1, { a: A, b: B })]);
  assert.deepEqual(run(engine, 0, [A, 1e308], [B, 1e308]), []);
});
