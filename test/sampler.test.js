'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Sampler, classify, distance } = require('../dist/sampler');

const S = 1000;
const MIN = 60 * S;

function setup(signals, { interval = 10, units = {} } = {}) {
  const items = [];
  const sampler = new Sampler({
    units: (path) => units[path],
    navigation: () => ({ sog: 0.1 }),
    emit: (item) => items.push(item),
    phase: 0,
  });
  sampler.configure(
    signals.map((s) => ({ source: 'a', level: 'history', ...s })),
    interval,
  );
  let now = 0;
  return {
    sampler,
    items,
    /** Moves one second at a time. `values(second)` returns [path, value, source?] rows. */
    run(seconds, values = () => []) {
      for (let i = 0; i < seconds; i++) {
        now += S;
        for (const [path, value, source = 'a'] of values(now / S)) {
          sampler.update(path, source, now, value, now);
        }
        sampler.collect(now);
      }
    },
    take: () => items.splice(0).map((item) => item.data),
  };
}

test('classify follows the type of signal', () => {
  const cases = [
    ['electrical.batteries.279.power', -120, 'W', 'fast'],
    ['electrical.batteries.279.current', -4.5, 'A', 'fast'],
    ['electrical.batteries.279.stateOfCharge', 0.8, 'ratio', 'fast'],
    ['tanks.fuel.0.currentLevel', 0.6, 'ratio', 'slow'],
    ['environment.inside.temperature', 291, undefined, 'slow'],
    ['propulsion.port.coolant', 350, 'K', 'slow'],
    ['electrical.ac.shore.connected', true, undefined, 'event'],
    ['electrical.switches.bank.0.1.state', 1, undefined, 'event'],
    ['electrical.chargers.276.chargingMode', 'bulk', undefined, 'event'],
    [
      'notifications.tanks.fuel',
      { state: 'alarm', method: [], message: 'Low' },
      undefined,
      'event',
    ],
    ['navigation.datetime', '2026-12-21T10:00:00Z', undefined, 'fast'],
    ['navigation.attitude', { roll: 0, pitch: 0, yaw: 0 }, undefined, 'fast'],
    ['navigation.position', { latitude: 59, longitude: 10 }, undefined, 'position'],
  ];
  for (const [path, value, units, kind] of cases) {
    assert.equal(classify(path, value, units, undefined), kind, path);
  }
  assert.equal(classify('electrical.batteries.279.voltage', 26, 'V', 0.1), 'slow');
});

test('fast values are sent at the interval from the server, latest value first seen on board', () => {
  const t = setup([{ path: 'p.power' }], { interval: 10 });
  t.run(60, (s) => [['p.power', s]]);
  const sent = t.take();
  assert.deepEqual(
    sent.map((m) => m.value),
    [1, 10, 20, 30, 40, 50, 60],
  );
  assert.equal(sent[1].ts, new Date(10 * S).toISOString());
});

test('intervals of 20 and 60 seconds and an override per signal are followed', () => {
  for (const [interval, override, expected] of [
    [20, undefined, 6],
    [60, undefined, 2],
    [60, 30, 4],
  ]) {
    const t = setup([{ path: 'p.power', interval_s: override }], { interval });
    t.run(5);
    t.run(114, (s) => [['p.power', s]]);
    assert.equal(t.take().length, expected, `interval ${interval}, override ${override}`);
  }
});

test('the same measurement is never sent twice', () => {
  const t = setup([{ path: 'p.power' }]);
  t.run(1, () => [['p.power', 5]]);
  t.run(600);
  assert.equal(t.take().length, 1);
});

test('slow values are sent on a change over the threshold, else every 5 minutes', () => {
  const t = setup([{ path: 'tanks.fuel.0.currentLevel' }]);
  const at = (level) => () => [['tanks.fuel.0.currentLevel', level]];
  t.run(60, at(0.5));
  assert.equal(t.take().length, 1);
  t.run(60, at(0.505));
  assert.equal(t.take().length, 0, 'below the threshold');
  t.run(10, at(0.51));
  assert.deepEqual(
    t.take().map((m) => m.value),
    [0.51],
  );
  t.run(600, at(0.51));
  assert.equal(t.take().length, 2, 'unchanged for 10 minutes');
});

test('the threshold and longest silence from the server are used', () => {
  const t = setup([{ path: 'tanks.fuel.0.currentLevel', deadband: 0.1, interval_s: 60 }]);
  t.run(10, () => [['tanks.fuel.0.currentLevel', 0.5]]);
  t.run(30, () => [['tanks.fuel.0.currentLevel', 0.55]]);
  assert.equal(t.take().length, 1);
  t.run(10, () => [['tanks.fuel.0.currentLevel', 0.6]]);
  assert.equal(t.take().length, 1, 'a change of exactly the threshold counts');
  t.run(60, () => [['tanks.fuel.0.currentLevel', 0.6]]);
  assert.equal(t.take().length, 1, 'after 60 seconds of silence');
});

test('on/off values are sent at once, in both directions', () => {
  const t = setup([{ path: 'shore.connected' }]);
  const { sampler } = t;
  sampler.update('shore.connected', 'a', 1000, true, 1000);
  sampler.update('shore.connected', 'a', 1100, true, 1100);
  sampler.update('shore.connected', 'a', 1200, false, 1200);
  sampler.update('shore.connected', 'a', 1300, true, 1300);
  assert.deepEqual(
    t.take().map((m) => [Date.parse(m.ts), m.value]),
    [
      [1000, true],
      [1200, false],
      [1300, true],
    ],
  );
});

test('a fluttering on/off value is limited, but its final state is sent', () => {
  const t = setup([{ path: 'shore.connected' }]);
  for (let i = 0; i < 500; i++) {
    t.sampler.update('shore.connected', 'a', 1000 + i, i % 2 === 0, 1000 + i);
  }
  assert.equal(t.take().length, 20);
  t.sampler.update('shore.connected', 'a', 1600, true, 1600);
  t.run(10);
  assert.equal(t.take().at(-1).value, true);
});

test('only selected signals and sources are sent', () => {
  const t = setup([{ path: 'p.power' }, { path: 'q.power', level: 'off' }]);
  t.run(30, (s) => [
    ['p.power', s],
    ['p.power', s, 'b'],
    ['q.power', s],
    ['r.power', s],
  ]);
  assert.deepEqual([...new Set(t.take().map((m) => `${m.path} ${m.source}`))], ['p.power a']);
  assert.deepEqual(t.sampler.paths, ['p.power']);
});

const position = (latitude, longitude = 10) => [['navigation.position', { latitude, longitude }]];

test('a boat at rest sends its position every 5 minutes as a sign of life', () => {
  const t = setup([{ path: 'navigation.position' }]);
  // GPS noise of a few metres.
  t.run(3600, (s) => position(59 + (s % 3) * 0.00002));
  const sent = t.take();
  assert.equal(sent.length, 12);
  assert.deepEqual(Object.keys(sent[0]), ['ts', 'lat', 'lon', 'sog']);
});

test('a moving boat sends its position each time it has moved far enough', () => {
  const t = setup([{ path: 'navigation.position' }]);
  // 5 m/s due north for 5 minutes = 1500 m.
  t.run(300, (s) => position(59 + (s * 5) / 111_195));
  const sent = t.take();
  assert.ok(sent.length >= 50 && sent.length <= 61, `${sent.length} positions`);
  for (let i = 1; i < sent.length; i++) assert.ok(distance(sent[i - 1], sent[i]) >= 25);
});

test('a second position source takes over only when the first is silent', () => {
  const t = setup([
    { path: 'navigation.position', source: 'a' },
    { path: 'navigation.position', source: 'b' },
  ]);
  const b = ['navigation.position', { latitude: 20, longitude: 10 }, 'b'];
  t.run(600, () => [...position(59), b]);
  assert.ok(t.take().every((p) => p.lat === 59));
  t.run(120, () => [b]);
  assert.equal(t.take().at(-1).lat, 20);
});

test('an impossible position is not sent', () => {
  const t = setup([{ path: 'navigation.position' }]);
  t.run(10, () => position(NaN));
  t.run(10, () => position(91));
  t.run(10, () => [['navigation.position', { latitude: null, longitude: null }]]);
  assert.equal(t.take().length, 0);
});

test('distance crosses the date line', () => {
  const metres = distance({ lat: 0, lon: 179.9999 }, { lat: 0, lon: -179.9999 });
  assert.ok(Math.abs(metres - 22.2) < 0.1, String(metres));
});

test('changing the configuration keeps what is known about unchanged signals', () => {
  const t = setup([{ path: 'p.power' }]);
  t.run(1, () => [['p.power', 1]]);
  t.take();
  t.sampler.configure([{ path: 'p.power', source: 'a', level: 'live' }], 10);
  t.run(30);
  assert.equal(t.take().length, 0, 'the measurement already sent is not repeated');
});
