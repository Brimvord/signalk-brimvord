import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createEngine, InvalidDefinitionsError, validateDefinitions } from '../index.ts';
import { kabola, uuid } from './helpers.js';

const EXAMPLES = new URL('../../contracts/v1/examples/computed.definition/', import.meta.url);

const codes = (definitions) =>
  validateDefinitions(definitions).map(({ index, code, path }) => [index, code, path]);

for (const kind of ['valid', 'invalid']) {
  for (const file of fs.readdirSync(new URL(`${kind}/`, EXAMPLES))) {
    test(`schema: ${kind}/${file}`, () => {
      const definition = JSON.parse(fs.readFileSync(new URL(`${kind}/${file}`, EXAMPLES), 'utf8'));
      const errors = validateDefinitions([definition]).filter(
        ({ code }) => code === 'schema' || code === 'unknown_kind',
      );
      assert.equal(errors.length === 0, kind === 'valid', JSON.stringify(errors));
    });
  }
}

test('schema errors say where the error is', () => {
  const { id, ...withoutId } = kabola({ hysteresis: -1 });
  assert.deepEqual(validateDefinitions([kabola(), { ...withoutId, id: uuid(2) }, null]), [
    {
      index: 1,
      id: uuid(2),
      code: 'schema',
      path: '/params/hysteresis',
      message: 'must be >= 0',
    },
    { index: 2, id: null, code: 'schema', path: '', message: 'must be object' },
  ]);
  assert.equal(validateDefinitions([withoutId])[0].id, null);
});

test('a kind from a newer version has its own code', () => {
  assert.deepEqual(codes([{ ...kabola(), kind: 'logic' }]), [[0, 'unknown_kind', '/kind']]);
});

test('the number of thresholds must match the states, and they must increase', () => {
  assert.deepEqual(codes([kabola({ thresholds: [10] })]), [
    [0, 'threshold_count', '/params/thresholds'],
  ]);
  assert.deepEqual(codes([kabola({ thresholds: [10, 20, 30] })]), [
    [0, 'threshold_count', '/params/thresholds'],
  ]);
  for (const thresholds of [
    [200, 10],
    [10, 10],
  ]) {
    assert.deepEqual(codes([kabola({ thresholds })]), [
      [0, 'threshold_order', '/params/thresholds/1'],
    ]);
  }
});

test('ids and state keys must be unique', () => {
  const definition = kabola();
  definition.output.states[2].key = 'off';
  assert.deepEqual(codes([definition]), [[0, 'duplicate_key', '/output/states/2/key']]);
  assert.deepEqual(codes([kabola(), kabola()]), [[1, 'duplicate_id', '/id']]);
});

test('unknown references are found', () => {
  assert.deepEqual(codes([kabola({ input: { computedId: uuid(9) } })]), [
    [0, 'unknown_reference', '/inputs/0/computedId'],
  ]);
});

test('a state cannot be the input of "states"', () => {
  const definitions = [kabola(), kabola({ id: uuid(2), input: { computedId: uuid(1) } })];
  assert.deepEqual(codes(definitions), [[1, 'input_type', '/inputs/0/computedId']]);
});

test('cycles are found, but only for the definitions in them', () => {
  const uses = (id, computedId) =>
    kabola({ id: uuid(id), input: { computedId: uuid(computedId) } });
  const inCycle = (definitions) =>
    validateDefinitions(definitions)
      .filter(({ code }) => code === 'cycle')
      .map(({ index }) => index);
  assert.deepEqual(inCycle([uses(1, 1)]), [0]);
  assert.deepEqual(
    inCycle([uses(1, 2), uses(2, 3), uses(3, 1), uses(4, 1), kabola({ id: uuid(5) })]),
    [0, 1, 2],
  );
});

test('createEngine rejects invalid definitions', () => {
  assert.throws(
    () => createEngine([kabola({ thresholds: [10] })]),
    (error) =>
      error instanceof InvalidDefinitionsError && error.errors[0].code === 'threshold_count',
  );
});
