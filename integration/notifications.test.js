'use strict';

// End to end: notifications that are set and removed in a real Signal K server.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { ContractServer } = require('../test/helpers/contract-server');
const { SignalKServer } = require('./lib/signalk-server');

let api;
let signalk;

before(async () => {
  api = await new ContractServer().start();
  signalk = new SignalKServer({
    configuration: { pairingCode: api.code, advanced: { apiUrl: api.url } },
  });
  await signalk.start();
  await signalk.until('pairing', () => api.count('/v1/config', 200) > 0);
});

after(async () => {
  await signalk.stop();
  await api.stop();
  signalk.remove();
});

test('sends a notification when it is set and when it is removed', async () => {
  const LOW_BATTERY = 'notifications.electrical.batteries.1.lowBattery';
  const ANCHOR = 'notifications.navigation.anchor';
  const of = (signalPath) => api.notifications.filter((n) => n.path === signalPath);
  const alarm = { state: 'alarm', message: 'Battery low', method: ['visual', 'sound'] };
  await signalk.sendValue(ANCHOR, { state: 'warn', message: 'Dragging', method: ['visual'] });
  await sleep(2000);
  assert.equal(api.count('/v1/notifications'), 0, 'not supported yet');

  api.setConfig({ features: { notifications: true } });
  await signalk.until('the snapshot', () => of(ANCHOR).length === 1);

  await signalk.sendValue(LOW_BATTERY, alarm);
  await signalk.until('the alarm', () => of(LOW_BATTERY).length === 1, 5);
  await signalk.sendValue(LOW_BATTERY, alarm);
  await sleep(2000);
  await signalk.sendValue(LOW_BATTERY, null);
  await signalk.until('the removal', () => of(LOW_BATTERY).length === 2, 5);

  const [set, removed] = of(LOW_BATTERY);
  assert.deepEqual({ ...alarm, path: LOW_BATTERY, source: set.source, ts: set.ts }, set);
  assert.ok(Date.now() - Date.parse(set.ts) < 30_000);
  assert.equal(removed.state, null);
  assert.equal(removed.source, set.source);
  assert.ok(Date.parse(removed.ts) > Date.parse(set.ts));
  await sleep(2000);
  assert.equal(of(LOW_BATTERY).length, 2);
  assert.equal(of(ANCHOR).length, 1);
  assert.equal(api.notifications.length, 3, 'nothing about values in their normal zone');
  await signalk.untilStatus(/Notifications: 3 sent in the last hour$/);
  assert.deepEqual(api.violations, []);
  assert.ok(!signalk.log.includes('Battery low'));
});
