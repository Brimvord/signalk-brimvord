import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createEngine, InvalidDefinitionsError, validateDefinitions } from '../index.ts';
import {
  booleanExpression,
  count,
  difference,
  duration,
  energy,
  kabola,
  logic,
  numberExpression,
  POWER,
  sum,
  timeSince,
  uuid,
} from './helpers.js';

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
  assert.deepEqual(codes([{ ...kabola(), kind: 'magic' }]), [[0, 'unknown_kind', '/kind']]);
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

const STATE = { computedId: uuid(1) };
const BOOLEAN = { computedId: uuid(2) };
const NUMBER = { computedId: uuid(3) };
const DEPENDENCIES = [
  kabola(),
  logic(2, { power: POWER }, [{ input: 'power', op: 'gt', value: 5 }]),
  difference(3, { a: POWER, b: POWER }),
];
const errorsIn = (definition) =>
  validateDefinitions([...DEPENDENCIES, definition]).map(({ index, code, path, message }) => {
    assert.equal(index, 3);
    return [code, path, message];
  });

test('sum and difference need numbers', () => {
  for (const kind of [sum, difference]) {
    assert.deepEqual(errorsIn(kind(4, { a: NUMBER, b: POWER })), []);
    assert.deepEqual(errorsIn(kind(4, { a: STATE, b: BOOLEAN })), [
      [
        'input_type',
        '/inputs/0/computedId',
        `"${kind(4, {}).kind}" cannot use an input of type "state"`,
      ],
      [
        'input_type',
        '/inputs/1/computedId',
        `"${kind(4, {}).kind}" cannot use an input of type "boolean"`,
      ],
    ]);
  }
  assert.deepEqual(errorsIn(kabola({ id: uuid(4), input: BOOLEAN }))[0][0], 'input_type');
  assert.deepEqual(errorsIn(kabola({ id: uuid(4), input: NUMBER })), []);
});

test('conditions must fit the type of their input, and errors say which condition', () => {
  const inputs = { state: STATE, boolean: BOOLEAN, number: NUMBER, signal: POWER };
  const errors = (condition) =>
    errorsIn(logic(4, inputs, [{ input: 'signal', op: 'lt', value: 1 }, condition]));

  for (const valid of [
    { input: 'state', op: 'is', value: 'burner' },
    { input: 'boolean', op: 'is', value: false, not: true },
    { input: 'number', op: 'neq', value: 0 },
  ]) {
    assert.deepEqual(errors(valid), []);
  }
  for (const [condition, code, field, message] of [
    [
      { input: 'other', op: 'is', value: true },
      'unknown_input',
      'input',
      'there is no input with the key "other"',
    ],
    [
      { input: 'state', op: 'is', value: 'burn' },
      'unknown_state',
      'value',
      '"state" has no state "burn", only off, circulation, burner',
    ],
    [
      { input: 'state', op: 'is', value: true },
      'condition_type',
      'value',
      '"state" is a state, so value must be the key of a state',
    ],
    [
      { input: 'state', op: 'gt', value: 1 },
      'condition_type',
      'op',
      '"state" is a state, so op must be "is"',
    ],
    [
      { input: 'boolean', op: 'is', value: 'true' },
      'condition_type',
      'value',
      '"boolean" is true or false, so value must be true or false',
    ],
    [
      { input: 'boolean', op: 'eq', value: 1 },
      'condition_type',
      'op',
      '"boolean" is true or false, so op must be "is"',
    ],
    [
      { input: 'signal', op: 'is', value: true },
      'condition_type',
      'op',
      '"signal" is a number, so op must be gt, gte, lt, lte, eq or neq',
    ],
  ]) {
    assert.deepEqual(errors(condition), [
      [code, `/params/conditions/1/${field}`, `condition 2: ${message}`],
    ]);
  }
  assert.deepEqual(errors({ input: 'number', op: 'gt', value: '1' }), [
    ['schema', '/params/conditions/1/value', 'must be number'],
  ]);
});

test('words of the expression language cannot be keys of inputs to an expression', () => {
  assert.deepEqual(
    errorsIn(numberExpression(4, { x: POWER, not: POWER }, 'x')).map(([code, path]) => [
      code,
      path,
    ]),
    [['reserved_key', '/inputs/1/key']],
  );
});

test('an input with an unknown type gives no errors besides its own', () => {
  const inputs = { x: { computedId: uuid(9) } };
  const own = [
    [
      'unknown_reference',
      '/inputs/0/computedId',
      `there is no computed data point with the id ${uuid(9)}`,
    ],
  ];
  for (const definition of [
    logic(4, inputs, [{ input: 'x', op: 'is', value: 'burner' }]),
    numberExpression(4, inputs, 'if(x, 1, 2)'),
    booleanExpression(4, inputs, 'x == "burner" or x > 1'),
  ]) {
    assert.deepEqual(errorsIn(definition), own);
  }
});

test('duration, count and time_since need a state, or true or false', () => {
  for (const [kind, params] of [
    [duration, { period: 'today' }],
    [count, { period: 'last7d' }],
    [timeSince, {}],
  ]) {
    const errors = (input, state) => errorsIn(kind(4, input, { ...params, ...state }));
    const { kind: name } = kind(4, STATE);
    assert.deepEqual(errors(STATE, { stateKey: 'burner' }), []);
    assert.deepEqual(errors(BOOLEAN, { value: false }), []);
    assert.deepEqual(errors(STATE, { stateKey: 'burn' }), [
      [
        'unknown_state',
        '/params/stateKey',
        'the input has no state "burn", only off, circulation, burner',
      ],
    ]);
    assert.deepEqual(errors(STATE, { value: true }), [
      ['condition_type', '/params/value', 'the input is a state, so use stateKey and not value'],
    ]);
    assert.deepEqual(errors(BOOLEAN, { stateKey: 'burner' }), [
      [
        'condition_type',
        '/params/stateKey',
        'the input is true or false, so use value and not stateKey',
      ],
    ]);
    const message = `"${name}" cannot use an input of type "number"`;
    assert.deepEqual(errors(NUMBER, { value: true }), [
      ['input_type', '/inputs/0/computedId', message],
    ]);
    assert.deepEqual(errors(POWER, { value: true }), [['input_type', '/inputs/0', message]]);
  }
});

test('energy needs a number', () => {
  const params = { period: 'today' };
  assert.deepEqual(errorsIn(energy(4, POWER, params)), []);
  assert.deepEqual(errorsIn(energy(4, NUMBER, params)), []);
  for (const input of [STATE, BOOLEAN]) {
    assert.equal(errorsIn(energy(4, input, params))[0][0], 'input_type');
  }
});

test('the period must be known', () => {
  assert.deepEqual(errorsIn(energy(4, POWER, { period: 'last30d' })), [
    ['schema', '/params/period', 'must be equal to one of the allowed values'],
  ]);
});

test('entryDelayS can only have states that exist', () => {
  const definition = kabola({ id: uuid(4), entryDelayS: { burner: 5, constructor: 5 } });
  assert.deepEqual(errorsIn(definition), [
    [
      'unknown_state',
      '/params/entryDelayS/constructor',
      'there is no state "constructor", only off, circulation, burner',
    ],
  ]);
});

test('minDurationS can be left out only when there is a delay', () => {
  const definition = (params) =>
    logic(4, { power: POWER }, [{ input: 'power', op: 'gt', value: 5 }], params);
  assert.deepEqual(errorsIn(definition({ onDelayS: 5 })), []);
  assert.deepEqual(errorsIn(definition({ offDelayS: 5 })), []);
  assert.deepEqual(errorsIn(definition({ minDurationS: undefined })), [
    ['schema', '/params', "must have required property 'minDurationS'"],
  ]);
});
