import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createEngine } from '../index.ts';
import {
  at,
  booleanExpression,
  kabola,
  logic,
  measure,
  numberExpression,
  randomizer,
  signal,
  sum,
  uuid,
} from './helpers.js';

const A = signal('a');
const B = signal('b');
const KABOLA = { computedId: uuid(1) };
const ABOVE = { computedId: uuid(2) };

/** `delays` turns a minimum duration into the params to use. */
const definitions = (minDurationS, delays = () => ({ minDurationS })) => [
  kabola({ input: A, ...delays(['off', 'circulation', 'burner']) }),
  logic(
    2,
    { kabola: KABOLA, b: B },
    [
      { input: 'kabola', op: 'is', value: 'burner', not: true },
      { input: 'b', op: 'gt', value: 100 },
    ],
    { combine: 'any', ...delays() },
  ),
  sum(3, { a: A, b: B }),
  numberExpression(4, { kabola: KABOLA, a: A }, 'if(kabola == "burner", a / 4, 0)'),
  booleanExpression(5, { above: ABOVE, a: A }, 'above and a < 250', delays()),
];

/** 2000 measurements at random times in calls of random size, some late or unknown. */
function playRandom(engine, seed) {
  const random = randomizer(seed);
  const changes = [];
  let seconds = 0;
  for (let sent = 0; sent < 2000;) {
    const batch = Array.from({ length: 1 + random(20) }, () => {
      seconds += random(30);
      const value = random(25) === 0 ? null : random(400);
      return measure(seconds - (random(10) === 0 ? 40 : 0), value, random(2) ? A : B);
    });
    sent += batch.length;
    changes.push(...engine.update(batch, at(seconds)));
  }
  return changes;
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// What the version before the delays and the kinds that depend on time gave
// (commit 922d25e), for the same definitions and measurements.
const BEFORE = {
  0: [11834, '6d8723f7ca51062516f836adc004f269687abe261999a3b01353fd11a0c856d7'],
  30: [9726, 'aee3e2a54a552f1cec6b6c3019b96ff7cfd4a407c444afcf9b1f497843a12fbe'],
  90.5: [8321, 'b5ef12d7c40d19590218ffbf84f0b087da8a9ac4419a282c63063e912504b3e1'],
};

for (const [minDurationS, [length, hash]] of Object.entries(BEFORE)) {
  test(`minDurationS ${minDurationS} gives the same as in the version before the delays`, () => {
    const engine = createEngine(definitions(Number(minDurationS)));
    const changes = [1, 2, 3].flatMap((seed) =>
      playRandom(createEngine(definitions(Number(minDurationS))), seed),
    );
    const state = (playRandom(engine, 4), engine.getState());
    assert.deepEqual([changes.length, digest([changes, state, engine.current()])], [length, hash]);
  });
}

test('the same delay both ways gives the same as a minimum duration', () => {
  const delays = (states) =>
    states
      ? { minDurationS: 0, entryDelayS: Object.fromEntries(states.map((key) => [key, 30])) }
      : { onDelayS: 30, offDelayS: 30 };
  assert.deepEqual(
    playRandom(createEngine(definitions(30, delays)), 5),
    playRandom(createEngine(definitions(30)), 5),
  );
});

test('empty updates do not change what definitions with minDurationS give in the end', () => {
  for (const minDurationS of [0, 30, 90.5]) {
    const plain = createEngine(definitions(minDurationS));
    const before = playRandom(plain, 6);
    const engine = createEngine(definitions(minDurationS));
    let assumed = 0;
    const withEmpty = {
      update(batch, now) {
        const changes = engine.update(batch, now);
        const empty = engine.update([], new Date(Date.parse(now) + 20000).toISOString());
        assert.ok(empty.every(({ projected }) => projected));
        assumed += empty.length;
        return changes;
      },
    };
    // What confirms or takes back an assumed change says nothing new.
    const real = playRandom(withEmpty, 6).filter(
      ({ projected, value, previous }) => !projected && value !== previous,
    );
    assert.deepEqual(real, before);
    assert.equal(assumed > 0, minDurationS > 0);
  }
});
