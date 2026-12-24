'use strict';

// End to end: a real Signal K server with the packed plugin and played back
// data, against a server that implements the contract and validates everything.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { ContractServer } = require('../test/helpers/contract-server');
const { SignalKServer } = require('./lib/signalk-server');

const POWER = 'electrical.batteries.279.power';
const SHORE = 'electrical.ac.shore.connected';
const FUEL = 'tanks.fuel.0.currentLevel';
const TEMPERATURE = 'environment.inside.temperature';
const DEPTH = 'environment.depth.belowTransducer';
const VICTRON_GPS = 'venus.com.victronenergy.gps.100';

let api;
let signalk;

before(async () => {
  api = await new ContractServer().start();
  signalk = new SignalKServer({
    configuration: { pairingCode: api.code, advanced: { apiUrl: api.url } },
  });
  await signalk.start();
});

after(async () => {
  await signalk.stop();
  await api.stop();
  signalk.remove();
});

/** Waits for a condition, and fails with the server log if it never holds. */
async function until(what, condition, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`Timeout: ${what}\n${signalk.log}`);
    await sleep(200);
  }
}

const untilStatus = (expected) =>
  until(`status ${expected}`, async () => expected.test(await signalk.status()));

const sent = (signalPath) => [...api.measurements.values()].filter((m) => m.path === signalPath);
const catalogOf = (signalPath) => [...api.catalog.values()].filter((s) => s.path === signalPath);

test('pairs, and keeps the token out of settings and logs', async () => {
  await until('pairing', () => api.count('/v1/config', 200) > 0);
  assert.equal(api.agent.signalk_version, '2.27.0');
  const options = JSON.parse(fs.readFileSync(signalk.optionsFile, 'utf8'));
  assert.deepEqual(options, {
    enabled: true,
    configuration: { advanced: { apiUrl: api.url } },
  });
  const token = path.join(signalk.dataDir, 'token');
  assert.equal(fs.readFileSync(token, 'utf8'), api.token);
  assert.equal(fs.statSync(token).mode & 0o777, 0o600);
  await untilStatus(/^Connected – no signals selected/);
});

test('sends a catalog with metadata from both Victron and NMEA 2000', async () => {
  await until('catalog', () => api.catalog.size > 0);
  const [battery] = catalogOf('electrical.batteries.279.capacity.stateOfCharge');
  assert.equal(battery.units, 'ratio');
  assert.equal(battery.displayName, 'House battery');
  assert.equal(battery.zones.length, 2);
  assert.equal(typeof battery.value, 'number');
  assert.ok(Date.now() - Date.parse(battery.ts) < 60_000);
  assert.equal(catalogOf(DEPTH)[0].units, 'm');
  assert.equal(catalogOf('navigation.position').length, 2, 'both position sources');
  assert.ok(![...api.catalog.values()].some((s) => s.source.startsWith('ais')));
});

test('sends the selected signals, each in its own way', async () => {
  // Select signals from the catalog, as the portal does.
  const signals = [POWER, SHORE, FUEL, TEMPERATURE, DEPTH].map((signalPath) => ({
    path: signalPath,
    source: catalogOf(signalPath)[0].source,
    level: 'history',
  }));
  signals.push({ path: 'navigation.position', source: VICTRON_GPS, level: 'history' });
  api.setConfig({ signals });
  await until('three batches of fast values', () => sent(POWER).length >= 3, 90);
  await until('shore power off and on', () => new Set(sent(SHORE).map((m) => m.value)).size === 2);

  const times = sent(POWER).map((m) => Date.parse(m.ts));
  for (let i = 2; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap > 7000 && gap < 13_000, `fast values every 10 seconds, not ${gap}`);
  }
  assert.ok(sent(DEPTH).length >= 3);
  assert.equal(sent(FUEL).length, 1, 'small changes in a tank are not sent');
  assert.equal(sent(TEMPERATURE).length, 1);
  assert.equal(api.positions.size, 1, 'at rest');
  const [position] = api.positions.values();
  assert.ok(Math.abs(position.lat - 59.9075) < 0.001, 'only the selected source');
  assert.equal(typeof position.sog, 'number');
  const change = sent(SHORE)[1];
  const batch = api.batches.find((b) => b.measurements.some((m) => m.ts === change.ts));
  assert.ok(batch.receivedAt - Date.parse(change.ts) < 3000, 'on/off values are sent at once');
  await untilStatus(/^Connected – last sent \d+ s ago$/);
});

test('an outage with a restart of Signal K loses nothing', async () => {
  const before = sent(POWER).length;
  const start = Date.now();
  api.intercept = () => ({ hangUp: true });
  await untilStatus(/^No contact with Brimvord – storing locally/);
  await sleep(12_000);
  await signalk.stop();
  assert.ok(fs.readdirSync(path.join(signalk.dataDir, 'buffer')).length > 0);
  await signalk.start();
  // Collection goes on without contact, from the saved configuration.
  await sleep(15_000);
  api.intercept = () => undefined;
  const expected = () => before + Math.floor((Date.now() - start) / 10_000) - 2;
  await until('the stored data', () => sent(POWER).length >= expected());
  await until('an empty buffer', () => {
    return fs.readdirSync(path.join(signalk.dataDir, 'buffer')).length === 0;
  });
  assert.deepEqual(api.dropped, []);
  await untilStatus(/^Connected/);
});

test('a revoked token stops sending until the boat is paired again', async () => {
  api.token = `another_fake_token_${'1'.repeat(20)}`;
  await untilStatus(/^Token revoked – pair again$/);
  assert.ok(!fs.existsSync(path.join(signalk.dataDir, 'token')));
  const requests = api.requests.length;
  await sleep(3000);
  assert.equal(api.requests.length, requests);

  api.code = 'TEST-0002';
  const measurements = api.measurements.size;
  await signalk.savePluginConfig({ pairingCode: api.code, advanced: { apiUrl: api.url } });
  await until('data after pairing again', () => api.measurements.size > measurements);
});

test('everything followed the contract, and nothing leaked to the log', () => {
  assert.deepEqual(api.violations, []);
  assert.ok(!signalk.log.includes(api.token));
  assert.ok(!signalk.log.includes('TEST-000'));
  assert.doesNotMatch(signalk.log, /Unexpected error|callback error/);
});
