import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import { at, kabola, logic, measure, POWER, signal, uuid } from './helpers.js';

const OUTSIDE = signal('outside');
const AC_IN = signal('acIn');

// "Alt ok": three levels, listed in the opposite order of the dependencies.
const ALL_OK = [
  logic(3, { kabolaOk: { computedId: uuid(2) }, outside: OUTSIDE, acIn: AC_IN }, [
    { input: 'kabolaOk', op: 'is', value: true },
    { input: 'outside', op: 'gt', value: 273.15 },
    { input: 'acIn', op: 'gt', value: 100 },
  ]),
  logic(2, { kabola: { computedId: uuid(1) } }, [
    { input: 'kabola', op: 'is', value: 'off', not: true },
  ]),
  kabola({ minDurationS: 0 }),
];

test('"Alt ok": the right result and explanation for every combination', () => {
  const cases = [
    { result: true, power: 50, outside: 280, acIn: 230 },
    { result: false, power: 0, outside: 273.15, acIn: 0 },
    { result: null, power: null, outside: null, acIn: null },
  ];
  for (const a of cases) {
    for (const b of cases) {
      for (const c of cases) {
        const results = [a.result, b.result, c.result];
        const expected = results.includes(false) ? false : results.includes(null) ? null : true;
        const explanation = [
          { condition: 0, result: a.result, value: a.result },
          { condition: 1, result: b.result, value: b.outside },
          { condition: 2, result: c.result, value: c.acIn },
        ];
        const engine = createEngine(ALL_OK);
        const changes = engine.update(
          [measure(0, a.power), measure(0, b.outside, OUTSIDE), measure(0, c.acIn, AC_IN)],
          at(0),
        );
        assert.deepEqual(
          changes.filter(({ id }) => id === uuid(3)),
          expected === null
            ? []
            : [{ id: uuid(3), value: expected, ts: at(0), previous: null, explanation }],
        );
        assert.deepEqual(engine.current()[0], {
          id: uuid(3),
          value: expected,
          ts: expected === null ? null : at(0),
          explanation,
        });
      }
    }
  }
});

test('a chain of three levels changes in one call, and only logic has an explanation', () => {
  const engine = createEngine(ALL_OK);
  engine.update([measure(0, 50), measure(0, 280, OUTSIDE), measure(0, 230, AC_IN)], at(0));
  const changes = engine.update([measure(10, 0)], at(10));
  assert.deepEqual(
    changes.map(({ id, value, previous }) => [id, value, previous]),
    [
      [uuid(1), 'off', 'circulation'],
      [uuid(2), false, true],
      [uuid(3), false, true],
    ],
  );
  assert.equal('explanation' in changes[0], false);
  assert.deepEqual(changes[1].explanation, [{ condition: 0, result: false, value: 'off' }]);
});

test('three-valued logic: any, all and not', () => {
  const A = signal('a');
  const B = signal('b');
  const run = (combine, a, b, not) => {
    const conditions = [
      { input: 'a', op: 'eq', value: 1, not },
      { input: 'b', op: 'eq', value: 1 },
    ];
    const engine = createEngine([logic(1, { a: A, b: B }, conditions, { combine })]);
    engine.update([measure(0, a, A), measure(0, b, B)], at(0));
    return engine.current()[0].value;
  };
  for (const [a, b, all, any] of [
    [1, 1, true, true],
    [1, 0, false, true],
    [0, 0, false, false],
    [1, null, null, true],
    [0, null, false, null],
    [null, null, null, null],
  ]) {
    assert.equal(run('all', a, b, false), all);
    assert.equal(run('any', a, b, false), any);
    // "not" on the first condition reverses 0 and 1, and leaves unknown.
    const reversed = a === null ? null : 1 - a;
    assert.equal(run('all', reversed, b, true), all);
    assert.equal(run('any', reversed, b, true), any);
  }
});

test('the operators for numbers', () => {
  for (const [op, below, same, above] of [
    ['gt', false, false, true],
    ['gte', false, true, true],
    ['lt', true, false, false],
    ['lte', true, true, false],
    ['eq', false, true, false],
    ['neq', true, false, true],
  ]) {
    [below, same, above].forEach((expected, i) => {
      const engine = createEngine([logic(1, { x: POWER }, [{ input: 'x', op, value: 5 }])]);
      engine.update([measure(0, 4 + i)], at(0));
      assert.equal(engine.current()[0].value, expected, `${4 + i} ${op} 5`);
    });
  }
});

test('a signal that is not a number is unknown', () => {
  for (const value of [true, '6', NaN, { x: 6 }]) {
    const engine = createEngine([logic(1, { x: POWER }, [{ input: 'x', op: 'gt', value: 5 }])]);
    assert.deepEqual(engine.update([measure(0, value)], at(0)), []);
    assert.deepEqual(engine.current()[0].explanation, [
      { condition: 0, result: null, value: null },
    ]);
  }
});

const above5 = (id, minDurationS) =>
  logic(id, { x: POWER }, [{ input: 'x', op: 'gt', value: 5 }], { minDurationS });

test('minimum duration: as for states, and the explanation is from when it was reached', () => {
  const engine = createEngine([above5(1, 30)]);
  const send = (seconds, value) =>
    engine
      .update([measure(seconds, value)], at(seconds))
      .map((change) => [change.ts, change.value, change.explanation[0].value]);

  assert.deepEqual(send(0, 0), [[at(0), false, 0]]); // the first value at once
  assert.deepEqual(send(10, 6), []);
  assert.deepEqual(send(39, 0), []); // too short
  assert.deepEqual(send(50, 7), []);
  // The result has not changed yet, but the explanation is of the latest value.
  assert.deepEqual(engine.current()[0], {
    id: uuid(1),
    value: false,
    ts: at(0),
    explanation: [{ condition: 0, result: true, value: 7 }],
  });
  assert.deepEqual(send(60, 8), []);
  assert.deepEqual(send(80, 1), [[at(80), true, 8]]); // 8 lasted until 80
  assert.deepEqual(send(100, null), [[at(100), null, null]]); // unknown at once
  assert.deepEqual(send(101, 9), [[at(101), true, 9]]);
});

test('what uses a changed definition starts again, and the others go on', () => {
  const definitions = (hysteresis) => [
    kabola({ minDurationS: 0, hysteresis }),
    logic(2, { kabola: { computedId: uuid(1) } }, [{ input: 'kabola', op: 'is', value: 'off' }]),
    logic(3, { ok: { computedId: uuid(2) } }, [{ input: 'ok', op: 'is', value: true }]),
    above5(4, 0),
  ];
  const before = createEngine(definitions(5));
  before.update([measure(0, 50)], at(0));
  const values = (engine) => engine.current().map(({ value }) => value);
  assert.deepEqual(values(before), ['circulation', false, false, true]);
  assert.deepEqual(values(createEngine(definitions(5), before.getState())), values(before));
  assert.deepEqual(values(createEngine(definitions(1), before.getState())), [
    null,
    null,
    null,
    true,
  ]);
});
