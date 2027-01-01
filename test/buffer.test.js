'use strict';

const { beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DataBuffer, ingestFormat, notificationFormat } = require('../dist/buffer');
const { Storage } = require('../dist/storage');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-01T00:00:00Z');

let dir;
let now;
let errors;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brimvord-test-'));
  now = START;
  errors = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Opens the buffer like a restarted plugin does. */
function open(options = {}) {
  const logError = (msg) => errors.push(msg);
  const storage = new Storage(dir, logError);
  return new DataBuffer({ format: ingestFormat, storage, now: () => now, logError, ...options });
}

const item = (ts = now, value = 1) => ({
  kind: 'measurement',
  data: { path: 'a.b', source: 's', ts: new Date(ts).toISOString(), value },
});
const files = () => fs.readdirSync(path.join(dir, 'buffer')).sort();
const values = (batch) => batch.measurements.map((m) => m.value);

function fill(buffer, count) {
  for (let i = 0; i < count; i++) buffer.add(item(now, i));
}

test('data stays in memory until it is spilled', async () => {
  const buffer = open();
  fill(buffer, 3);
  const batch = await buffer.next(true);
  assert.deepEqual(values(batch), [0, 1, 2]);
  assert.deepEqual(files(), []);
  buffer.delivered();
  assert.equal(buffer.total, 0);
});

test('a retry has the same id and content, even when new data arrives', async () => {
  const buffer = open();
  fill(buffer, 2);
  const first = JSON.stringify(await buffer.next(true));
  now += 5000;
  fill(buffer, 2);
  assert.equal(JSON.stringify(await buffer.next(true)), first);
  assert.equal(buffer.total, 4);
});

test('spilled data survives a restart with the same batch id', async () => {
  const buffer = open();
  fill(buffer, 5000);
  const { batch_id: id, sent_at: sentAt } = await buffer.next(true);
  buffer.spill();
  assert.equal(files().length, 3, 'a few large files');
  assert.ok(files().every((name) => name.endsWith('.json.gz')));

  const reopened = open();
  assert.equal(reopened.total, 5000);
  const seen = [];
  for (let batch; (batch = await reopened.next(false)); reopened.delivered()) {
    if (seen.length === 0) assert.deepEqual([batch.batch_id, batch.sent_at], [id, sentAt]);
    seen.push(...values(batch));
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 5000 }, (_, i) => i),
  );
  assert.deepEqual(files(), []);
});

test('buffer files can only be read by the owner', { skip: process.platform === 'win32' }, () => {
  const buffer = open();
  fill(buffer, 1);
  buffer.spill();
  const mode = fs.statSync(path.join(dir, 'buffer', files()[0])).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('leftovers of an interrupted write are removed and damaged files skipped', async () => {
  const buffer = open();
  fill(buffer, 4);
  buffer.spill();
  now += HOUR;
  fill(buffer, 2);
  buffer.spill();
  const bufferDir = path.join(dir, 'buffer');
  const damaged = path.join(bufferDir, files()[0]);
  fs.writeFileSync(damaged, fs.readFileSync(damaged).subarray(0, 20));
  fs.writeFileSync(path.join(bufferDir, 'half-written.json.gz.tmp'), 'x');

  const reopened = open();
  const batch = await reopened.next(false);
  assert.deepEqual(values(batch), [0, 1]);
  assert.deepEqual(batch.dropped, { count: 4, since: new Date(START).toISOString() });
  assert.equal(files().length, 1);
  assert.equal(errors.length, 1);
});

test('new data is sent before stored data', async () => {
  const buffer = open();
  fill(buffer, 1);
  buffer.spill();
  buffer.add(item(now, 'new'));
  assert.deepEqual(values(await buffer.next(true)), ['new']);
  buffer.delivered();
  assert.deepEqual(values(await buffer.next(true)), [0]);
});

test('data older than 7 days is dropped, oldest first, and reported once', async () => {
  const buffer = open();
  for (let day = 0; day < 10; day++) {
    fill(buffer, 10);
    buffer.spill();
    now += DAY;
  }
  const batch = await buffer.next(true);
  assert.equal(buffer.total, 70);
  assert.equal(batch.measurements[0].ts, new Date(START + 3 * DAY).toISOString());
  assert.deepEqual(batch.dropped, { count: 30, since: new Date(START).toISOString() });
  buffer.delivered();
  assert.equal((await buffer.next(true)).dropped, undefined);
});

test('an unreported loss survives a restart, a reported one does not come back', async () => {
  let buffer = open();
  fill(buffer, 10);
  buffer.spill();
  now += 8 * DAY;
  fill(buffer, 1);
  buffer.spill();

  buffer = open();
  const expected = { count: 10, since: new Date(START).toISOString() };
  assert.deepEqual((await buffer.next(true)).dropped, expected);
  // Interrupted before the server answered.
  buffer = open();
  assert.deepEqual((await buffer.next(true)).dropped, expected);
  buffer.delivered();

  buffer = open();
  fill(buffer, 1);
  assert.equal((await buffer.next(true)).dropped, undefined);
});

test('a loss reported by a batch that is itself dropped is added up', async () => {
  let buffer = open();
  fill(buffer, 10);
  buffer.spill();
  now += 8 * DAY;
  fill(buffer, 5);
  assert.equal((await buffer.next(true)).dropped.count, 10);
  buffer.spill();
  now += 8 * DAY;

  buffer = open();
  fill(buffer, 1);
  const { dropped } = await buffer.next(true);
  assert.deepEqual(dropped, { count: 15, since: new Date(START).toISOString() });
});

test('a stored batch that expires while it waits for a retry returns its report', async () => {
  let buffer = open();
  fill(buffer, 10);
  buffer.spill();
  now += 8 * DAY;
  fill(buffer, 5);
  buffer.spill();
  assert.equal((await buffer.next(false)).dropped.count, 10);
  now += 8 * DAY;
  fill(buffer, 1);
  assert.equal((await buffer.next(true)).dropped.count, 15);
});

test('the size limit drops the oldest files', () => {
  const buffer = open({ maxBytes: 1000 });
  for (let i = 0; i < 20; i++) {
    fill(buffer, 10);
    buffer.spill();
    now += HOUR;
  }
  const bytes = files().reduce(
    (sum, name) => sum + fs.statSync(path.join(dir, 'buffer', name)).size,
    0,
  );
  assert.ok(bytes <= 1000 && bytes > 0, String(bytes));
  assert.match(files().at(-1), /^0000000020_/);
});

test('a refused batch counts as dropped', async () => {
  const buffer = open();
  fill(buffer, 3);
  await buffer.next(true);
  buffer.discard();
  now += 1000;
  fill(buffer, 1);
  const batch = await buffer.next(true);
  assert.deepEqual(batch.dropped, { count: 3, since: new Date(START).toISOString() });
});

test('a batch that is too large is split until it is a single item', async () => {
  const buffer = open();
  fill(buffer, 5);
  const seen = [];
  const ids = new Set();
  for (let batch; (batch = await buffer.next(true));) {
    assert.ok(!ids.has(batch.batch_id), 'changed content needs a new id');
    ids.add(batch.batch_id);
    if (batch.measurements.length > 1) buffer.split();
    else {
      seen.push(...values(batch));
      buffer.delivered();
    }
  }
  assert.deepEqual(seen.sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual(files(), []);
});

test('batches stay below the size limit of the API', async () => {
  const buffer = open();
  for (let i = 0; i < 200; i++) buffer.add(item(now, 'x'.repeat(10_000)));
  let count = 0;
  for (let batch; (batch = await buffer.next(true)); buffer.delivered()) {
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) < 1_048_576);
    count += batch.measurements.length;
  }
  assert.equal(count, 200);
});

test('without a writable disk the data stays in memory up to a limit', async () => {
  const buffer = open({ maxMemoryItems: 100 });
  fs.rmSync(path.join(dir, 'buffer'), { recursive: true });
  fill(buffer, 50);
  buffer.spill();
  assert.equal(buffer.total, 50);
  assert.match(errors[0], /ENOENT/);
  fill(buffer, 60);
  assert.ok(buffer.total <= 100);
  assert.equal((await buffer.next(true)).dropped.count, 110 - buffer.total);
});

test('notifications have their own files, and their age counts from when they were stored', async () => {
  let evicted = 0;
  const options = { format: notificationFormat, onEvicted: () => evicted++ };
  let buffer = open(options);
  const ts = new Date(START - 30 * DAY).toISOString();
  buffer.add({ kind: 'notification', data: { path: 'notifications.a', ts } });
  buffer.spill();
  assert.ok(!fs.existsSync(path.join(dir, 'buffer')));
  assert.equal(fs.readdirSync(path.join(dir, 'buffer-notifications')).length, 1);

  now += 6 * DAY;
  buffer = open(options);
  assert.equal((await buffer.next(false)).notifications[0].path, 'notifications.a');
  assert.equal(evicted, 0);
  now += 2 * DAY;
  assert.equal(await buffer.next(false), null);
  assert.equal(evicted, 1);
  buffer.add({ kind: 'notification', data: { path: 'notifications.b', ts } });
  assert.deepEqual((await buffer.next(true)).dropped, { count: 1, since: ts });
  const measurements = open();
  fill(measurements, 1);
  assert.equal((await measurements.next(true)).dropped, undefined);
});
