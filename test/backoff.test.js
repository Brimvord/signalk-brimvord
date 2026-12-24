'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Backoff } = require('../dist/backoff');

/** The time from `now` until the backoff is ready again. */
function delayAfterFailure(backoff, now, retryAfter) {
  backoff.fail(now, retryAfter);
  let low = 0;
  while (!backoff.ready(now + low)) low += 250;
  return low;
}

test('the delay doubles from 1 second up to 5 minutes', () => {
  const backoff = new Backoff(() => 1);
  const delays = Array.from({ length: 11 }, () => delayAfterFailure(backoff, 0));
  assert.deepEqual(
    delays,
    [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * 1000),
  );
});

test('the delay is spread randomly between zero and the current maximum', () => {
  const backoff = new Backoff(() => 0.25);
  assert.equal(delayAfterFailure(backoff, 0), 250);
  assert.equal(delayAfterFailure(backoff, 0), 500);
  assert.equal(delayAfterFailure(backoff, 0), 1000);
});

test('Retry-After is a minimum, limited to an hour', () => {
  const backoff = new Backoff(() => 0);
  assert.equal(delayAfterFailure(backoff, 5000, 42_000), 42_000);
  assert.equal(delayAfterFailure(backoff, 5000, 1e9), 3_600_000);
});

test('a reset makes it ready at once and starts over', () => {
  const backoff = new Backoff(() => 1);
  backoff.fail(0);
  backoff.fail(0);
  backoff.reset();
  assert.ok(backoff.ready(0));
  assert.equal(delayAfterFailure(backoff, 0), 1000);
});
