import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, validateDefinitions } from '../index.ts';
import {
  at,
  booleanExpression,
  kabola,
  logic,
  measure,
  numberExpression,
  POWER,
  signal,
  uuid,
} from './helpers.js';

const [X, Y] = ['x', 'y'].map(signal);
const INPUTS = { x: X, y: Y, kabola: { computedId: uuid(1) }, ok: { computedId: uuid(2) } };
const DEPENDENCIES = [
  kabola({ minDurationS: 0 }),
  logic(2, { power: POWER }, [{ input: 'power', op: 'gt', value: 5 }]),
];

/** The value of an expression. x and y are unknown unless they are given. */
function evaluate(type, expression, { x = null, y = null, power = null } = {}) {
  const define = type === 'number' ? numberExpression : booleanExpression;
  const engine = createEngine([...DEPENDENCIES, define(3, INPUTS, expression)]);
  engine.update([measure(0, x, X), measure(0, y, Y), measure(0, power)], at(0));
  return engine.current()[2].value;
}

function firstError(type, expression) {
  const define = type === 'number' ? numberExpression : booleanExpression;
  const errors = validateDefinitions([...DEPENDENCIES, define(3, INPUTS, expression)]);
  assert.equal(errors.length, 1, `${expression}: ${JSON.stringify(errors)}`);
  assert.equal(errors[0].path, '/params/expression');
  return errors[0];
}

test('arithmetic and precedence', () => {
  for (const [expression, expected] of [
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['10 - 4 - 3', 3],
    ['100 / 10 / 5', 2],
    ['2 * 7 % 4', 2],
    ['-7 % 4', -3],
    ['7.5 % 2', 1.5],
    ['-x + 1', -2],
    ['- - x', 3],
    ['+x - -2', 5],
    ['-x * -y', 12],
    ['1.5e2+2E-1', 150.2],
    ['\tx\n*y ', 12],
    ['x*0*-1', 0],
  ]) {
    assert.equal(evaluate('number', expression, { x: 3, y: 4 }), expected, expression);
  }
});

test('comparisons, and, or, not', () => {
  for (const [expression, expected] of [
    ['x < 3', false],
    ['x <= 3', true],
    ['x > 2', true],
    ['x >= 3.1', false],
    ['x == 3', true],
    ['x != 3', false],
    ['x + 1 == y', true],
    ['true or false and false', true],
    ['(true or false) and false', false],
    ['not false or true', true],
    ['not (false or true)', false],
    ['not x == 4', true],
    ['not not true', true],
    ['not true and false', false],
    ['(x > 1) == (y > 1)', true],
    ['x > 1 and x < 5 and y == 4', true],
  ]) {
    assert.equal(evaluate('boolean', expression, { x: 3, y: 4 }), expected, expression);
  }
});

test('states are compared with their key in quotes, and true and false are used as they are', () => {
  const at250 = { power: 250 };
  assert.equal(evaluate('boolean', 'kabola == "burner"', at250), true);
  assert.equal(evaluate('boolean', '"off" == kabola', at250), false);
  assert.equal(evaluate('boolean', '(kabola) != ("off")', at250), true);
  assert.equal(evaluate('boolean', 'ok and kabola == "burner"', at250), true);
  assert.equal(evaluate('boolean', 'ok == false', at250), false);
  assert.equal(evaluate('boolean', 'kabola == "burner"'), null);
});

test('functions', () => {
  for (const [expression, expected] of [
    ['abs(-x)', 3],
    ['min(x, y)', 3],
    ['max(1, x, y, 2)', 4],
    ['round(2 / x, 2)', 0.67],
    ['round(1.005, 2)', 1.01],
    ['round(2.5, 0)', 3],
    ['round(-2.5, 0)', -3],
    ['round(1234, -2)', 1200],
    ['round(1.5e-9, 9)', 2e-9],
    ['round(1.5e25, 2)', 1.5e25],
    ['round(-0.1, 0)', 0],
    ['clamp(x, 0, 2)', 2],
    ['clamp(x, 5, 9)', 5],
    ['clamp(x, 0, 9)', 3],
    ['if(x > y, x, y) * 2', 8],
    ['if(x < y, if(false, 1, 2), 3)', 2],
  ]) {
    assert.equal(evaluate('number', expression, { x: 3, y: 4 }), expected, expression);
  }
  assert.equal(evaluate('boolean', 'if(x > 1, x == 3, false)', { x: 3 }), true);
});

test('an input can have the same name as a function', () => {
  const engine = createEngine([numberExpression(1, { min: X, if: Y }, 'min(min, if)')]);
  engine.update([measure(0, 3, X), measure(0, 2, Y)], at(0));
  assert.equal(engine.current()[0].value, 2);
});

test('unknown spreads, except where the other values decide', () => {
  // x is 1 and y is unknown.
  for (const expression of [
    'x + y',
    '0 * y',
    '-y',
    'abs(y)',
    'min(x, y)',
    'round(y, 1)',
    'clamp(x, 0, y)',
    'if(y > 1, 1, 1)',
    'if(x == 1, y, 1)',
  ]) {
    assert.equal(evaluate('number', expression, { x: 1 }), null, expression);
  }
  assert.equal(evaluate('number', 'if(x == 1, 2, y)', { x: 1 }), 2);
  for (const [expression, expected] of [
    ['y > 1', null],
    ['y == y', null],
    ['not y > 1', null],
    ['y > 1 and x == 1', null],
    ['y > 1 and x == 2', false],
    ['x == 2 and y > 1', false],
    ['y > 1 or x == 1', true],
    ['y > 1 or x == 2', null],
  ]) {
    assert.equal(evaluate('boolean', expression, { x: 1 }), expected, expression);
  }
});

test('division by zero, and numbers that are too large, are unknown', () => {
  for (const expression of ['x / y', 'x % y', 'y / y', '1 + x / y', '1 / (x / y)', '1e308 * 10']) {
    assert.equal(evaluate('number', expression, { x: 3, y: 0 }), null, expression);
  }
  assert.equal(evaluate('boolean', 'x / y > 1', { x: 3, y: 0 }), null);
});

test('errors have a code, a position and an explanation', () => {
  for (const [type, expression, code, message] of [
    ['number', 'x + 2*temp', 'unknown_name', 'unknown name "temp" at character 7'],
    ['number', 'sqrt(x)', 'unknown_name', 'unknown function "sqrt" at character 1'],
    ['number', 'x +', 'expression_syntax', 'the expression ends too early at character 4'],
    ['number', '  ', 'expression_syntax', 'the expression ends too early at character 3'],
    ['number', '(x + 1', 'expression_syntax', 'expected ")" at character 7'],
    ['number', '(x y)', 'expression_syntax', 'expected ")", not "y", at character 4'],
    ['number', 'x y', 'expression_syntax', 'unexpected "y" at character 3'],
    ['number', 'x)', 'expression_syntax', 'unexpected ")" at character 2'],
    ['number', '273,15', 'expression_syntax', 'unexpected "," at character 4'],
    ['number', '2x', 'expression_syntax', 'unexpected "x" at character 2'],
    ['number', '1e999', 'expression_syntax', 'too large number at character 1'],
    ['number', 'x ** 2', 'expression_syntax', 'unexpected "*" at character 4'],
    ['number', 'x + ø', 'expression_syntax', 'unexpected "ø" at character 5'],
    ['number', 'abs()', 'expression_syntax', '"abs" needs 1 value, not 0 at character 1'],
    [
      'number',
      'min(x)',
      'expression_syntax',
      '"min" needs at least 2 values, not 1 at character 1',
    ],
    ['boolean', 'x = 1', 'expression_syntax', 'use "==" to compare, at character 3'],
    [
      'boolean',
      '1 < x < 5',
      'expression_syntax',
      'comparisons cannot be chained, use "and" at character 7',
    ],
    [
      'boolean',
      'kabola == "burner',
      'expression_syntax',
      'missing the closing quote of the text that starts at character 11',
    ],
    [
      'boolean',
      'kabola == "burn"',
      'unknown_state',
      '"kabola" has no state "burn", only off, circulation, burner, at character 11',
    ],
    [
      'number',
      'x + ok',
      'expression_type',
      '"+" needs a number, not true or false, at character 5',
    ],
    ['number', '-kabola', 'expression_type', '"-" needs a number, not a state, at character 2'],
    [
      'boolean',
      'ok and x',
      'expression_type',
      '"and" needs true or false, not a number, at character 8',
    ],
    [
      'boolean',
      'not x',
      'expression_type',
      '"not" needs true or false, not a number, at character 5',
    ],
    [
      'boolean',
      'ok > 1',
      'expression_type',
      '">" needs a number, not true or false, at character 1',
    ],
    [
      'boolean',
      'ok == 1',
      'expression_type',
      'cannot compare true or false with a number at character 4',
    ],
    [
      'number',
      'if(x, 1, 2)',
      'expression_type',
      '"if" needs true or false, not a number, at character 4',
    ],
    [
      'number',
      'if(ok, 1, false)',
      'expression_type',
      'both results of "if" must have the same type at character 11',
    ],
    [
      'number',
      'round(x, 1.5)',
      'expression_type',
      'the decimals of "round" must be a whole number from -10 to 10 at character 10',
    ],
    [
      'number',
      'x > 1',
      'expression_type',
      'the result must be a number, not true or false, at character 1',
    ],
    [
      'boolean',
      ' x',
      'expression_type',
      'the result must be true or false, not a number, at character 2',
    ],
  ]) {
    const error = firstError(type, expression);
    assert.deepEqual([error.code, error.message], [code, message], expression);
    assert.ok(message.endsWith(` at character ${error.position}`));
  }
});

test('a state can only be compared with a key in quotes', () => {
  for (const [expression, position] of [
    ['kabola', 1],
    ['"off"', 1],
    ['kabola == kabola', 1],
    ['ok == kabola', 7],
    ['if(ok, kabola, kabola) == "off"', 8],
    ['x == "off"', 6],
    ['"off" == "off"', 1],
  ]) {
    const { code, position: actual } = firstError('boolean', expression);
    assert.deepEqual([code, actual], ['expression_type', position], expression);
  }
});

test('nothing outside the language can be reached', () => {
  for (const expression of [
    'constructor',
    '__proto__',
    'globalThis',
    'toString',
    'this',
    'constructor("return 1")',
    '__proto__(1)',
    'toString()',
    'eval("1")',
    'Function("1")',
    'x.constructor',
    'x["constructor"]',
    'x = 1',
    'x; 1',
    '`x`',
    "'x'",
    '() => 1',
    'x ? 1 : 2',
    '{}',
    'new Date()',
    '1 // comment',
    '\\u0078',
  ]) {
    const { code } = firstError('number', expression);
    assert.ok(['unknown_name', 'expression_syntax'].includes(code), `${expression}: ${code}`);
  }
});

test('at most 500 characters', () => {
  const ofLength = (length) => 'x'.padEnd(length);
  assert.equal(evaluate('number', ofLength(500), { x: 1 }), 1);
  assert.equal(firstError('number', ofLength(501)).code, 'schema');
});

test('at most 32 levels', () => {
  const parentheses = (n) => `${'('.repeat(n)}x${')'.repeat(n)}`;
  const calls = (n) => `${'abs('.repeat(n)}x${')'.repeat(n)}`;
  const signs = (n) => `${'-'.repeat(n)}x`;
  for (const nest of [parentheses, calls, signs]) {
    assert.equal(evaluate('number', nest(32), { x: 1 }), 1);
  }
  const nots = (n) => `${'not '.repeat(n)}ok`;
  assert.equal(evaluate('boolean', nots(32), { power: 50 }), true);
  for (const [type, expression, position] of [
    ['number', parentheses(33), 33],
    ['number', calls(33), 129],
    ['number', signs(33), 33],
    ['boolean', nots(33), 129],
  ]) {
    const error = firstError(type, expression);
    assert.equal(error.message, `more than 32 levels at character ${position}`);
  }
  // A long expression is not a deep one.
  assert.equal(evaluate('number', Array(200).fill('x').join('+'), { x: 1 }), 200);
});

test('minimum duration for true and false', () => {
  const engine = createEngine([booleanExpression(1, { x: X }, 'x > 5', { minDurationS: 30 })]);
  const send = (seconds, x) =>
    engine
      .update([measure(seconds, x, X)], at(seconds))
      .map(({ ts, value, previous }) => [ts, value, previous]);
  assert.deepEqual(send(0, 0), [[at(0), false, null]]);
  assert.deepEqual(send(10, 6), []);
  assert.deepEqual(send(39, 6), []);
  assert.deepEqual(send(45, 0), [[at(40), true, false]]);
  assert.deepEqual(send(50, null), [[at(50), null, true]]);
});
