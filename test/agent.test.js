'use strict';

const { afterEach, beforeEach, mock, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Agent } = require('../dist/agent');
const { ContractServer } = require('./helpers/contract-server');
const { FakeApp, FakeClock } = require('./helpers/fakes');

const DAY = 24 * 3600;
const POWER = { path: 'electrical.batteries.279.power', source: 'venus.battery.279' };
const SHORE = { path: 'electrical.ac.shore.connected', source: 'venus.vebus.276' };

let app;
let clock;
let server;
let agent;

beforeEach(async () => {
  // The tests call tick() themselves.
  mock.timers.enable({ apis: ['setInterval'] });
  app = new FakeApp();
  clock = new FakeClock();
  server = await new ContractServer().start();
  server.config.signals = [
    { ...POWER, level: 'history' },
    { ...SHORE, level: 'live' },
  ];
});

afterEach(async () => {
  agent?.stop();
  agent = undefined;
  await server.stop();
  app.remove();
  mock.timers.reset();
  assert.deepEqual(server.violations, []);
});

function start(settings = {}) {
  agent = new Agent(
    app,
    { advanced: { apiUrl: server.url }, ...settings },
    {
      version: '0.1.0',
      platform: 'linux-test',
      now: clock.now,
      monotonic: clock.monotonic,
      random: () => 0.5,
    },
  );
  agent.start();
}

const timestamp = () => new Date(clock.wall).toISOString();
const emit = ({ path: p, source }, value) => app.emit(p, value, timestamp(), source);

/** Lets time pass in steps of a second. */
async function run(seconds, each = () => {}) {
  for (let i = 0; i < seconds; i++) {
    clock.advance(1000);
    each(i);
    await agent.tick();
  }
}

/** Lets a long time pass in larger steps. */
async function skip(seconds, step, each = () => {}) {
  for (let i = 0; i < seconds; i += step) {
    clock.advance(step * 1000);
    each(i);
    await agent.tick();
  }
}

async function startPaired() {
  start({ pairingCode: server.code });
  await run(2);
}

const file = (name) => path.join(app.dataDir, name);
const lastStatus = () => app.status.message;

test('without a pairing code nothing is sent', async () => {
  start();
  await run(60);
  assert.deepEqual(app.status, { type: 'status', message: 'Waiting for pairing code' });
  assert.equal(server.requests.length, 0);
});

test('a pairing code is exchanged for a token that is stored apart and never shown', async () => {
  start({ pairingCode: ' test-0001 ' });
  assert.equal(lastStatus(), 'Pairing with Brimvord…');
  await run(10, () => emit(POWER, 100));

  assert.equal(fs.readFileSync(file('token'), 'utf8'), server.token);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file('token')).mode & 0o777, 0o600);
  }
  assert.deepEqual(app.savedOptions, { advanced: { apiUrl: server.url } });
  assert.deepEqual(server.agent, {
    name: 'signalk-brimvord',
    version: '0.1.0',
    signalk_version: '2.27.0',
    platform: 'linux-test',
  });
  const visible = JSON.stringify([app.statuses, app.errors, app.debugs, app.savedOptions]);
  assert.ok(!visible.includes(server.token));
  assert.ok(!fs.readFileSync(file('state.json'), 'utf8').includes(server.token));
});

test('a refused pairing code is not tried again', async () => {
  start({ pairingCode: 'WRNG-0000' });
  await run(120);
  assert.equal(server.count('/v1/pair'), 1);
  assert.equal(app.status.type, 'error');
  assert.match(lastStatus(), /not accepted/);
  assert.equal(app.savedOptions.pairingCode, undefined);
});

test('a malformed pairing code is reported without asking the server', async () => {
  start({ pairingCode: 'ABC' });
  await run(5);
  assert.equal(server.requests.length, 0);
  assert.match(lastStatus(), /must look like/);
});

test('pairing is retried while there is no contact', async () => {
  server.intercept = () => ({ hangUp: true });
  start({ pairingCode: server.code });
  await run(20);
  assert.match(lastStatus(), /No contact .* pair again/);
  server.intercept = () => undefined;
  await run(60);
  assert.match(lastStatus(), /^Connected/);
});

test('a used code saved again does not break a working pairing', async () => {
  const code = server.code;
  await startPaired();
  agent.stop();
  start({ pairingCode: code });
  await run(10, () => emit(POWER, 1));
  assert.match(lastStatus(), /^Connected – last sent/);
});

test('an invalid API address is refused', async () => {
  start({ advanced: { apiUrl: 'http://example.com' } });
  assert.match(lastStatus(), /Invalid API address/);
  await run(5);
});

test('only selected signals are subscribed to and sent', async () => {
  await startPaired();
  assert.deepEqual(app.subscribed.sort(), [SHORE.path, POWER.path].sort());
  await run(60, (i) => {
    emit(POWER, i);
    app.emit('electrical.batteries.279.voltage', 26, timestamp(), POWER.source);
  });
  const paths = new Set([...server.measurements.values()].map((m) => m.path));
  assert.deepEqual([...paths], [POWER.path]);
  assert.ok(server.measurements.size >= 6 && server.measurements.size <= 7);
  assert.match(lastStatus(), /^Connected – last sent \d+ s ago\. /);
});

test('values from other vessels are ignored', async () => {
  await startPaired();
  await run(20, () =>
    app.subscriptions[0].onDelta({
      context: 'vessels.urn:mrn:imo:mmsi:123456789',
      updates: [
        {
          $source: POWER.source,
          timestamp: timestamp(),
          values: [{ path: POWER.path, value: 1 }],
        },
      ],
    }),
  );
  assert.equal(server.measurements.size, 0);
});

test('an on/off value is sent at the next tick with the time it was measured', async () => {
  await startPaired();
  await run(11);
  const before = server.batches.length;
  const measured = timestamp();
  emit(SHORE, true);
  await run(1);
  assert.equal(server.batches.length, before + 1);
  assert.equal(server.batches.at(-1).measurements[0].ts, measured);
});

test('configuration is polled every 30 seconds with an ETag and changes take effect', async () => {
  await startPaired();
  await run(300);
  const polls = server.count('/v1/config');
  assert.ok(polls >= 10 && polls <= 11, String(polls));
  assert.equal(server.count('/v1/config', 200), 1);

  server.setConfig({ interval_s: 60, signals: [{ ...SHORE, level: 'live' }] });
  await run(31);
  assert.deepEqual(app.subscribed, [SHORE.path]);
  assert.equal(agent.intervalS, 60);
  server.setConfig({ signals: [] });
  await run(36);
  assert.match(lastStatus(), /^Connected – no signals selected in Brimvord\. /);
});

test('401 stops everything, keeps the data and asks for a new pairing', async () => {
  await startPaired();
  server.intercept = ({ path: p }) =>
    p === '/v1/ingest' ? { status: 503, code: 'unavailable' } : undefined;
  await run(30, (i) => emit(POWER, i));
  server.intercept = () => ({ status: 401, code: 'token_revoked' });
  await run(31);
  const requests = server.requests.length;
  await run(120, (i) => emit(POWER, i));
  assert.equal(server.requests.length, requests, 'no more requests');
  assert.deepEqual(app.status, { type: 'error', message: 'Token revoked – pair again' });
  assert.ok(!fs.existsSync(file('token')));
  assert.ok(fs.readdirSync(file('buffer')).length > 0, 'unsent data is kept');

  // The explanation survives a restart, and a new pairing sends the data that was kept.
  agent.stop();
  start();
  assert.equal(lastStatus(), 'Token revoked – pair again');
  agent.stop();
  server.intercept = () => undefined;
  server.code = 'TEST-0002';
  start({ pairingCode: 'TEST-0002' });
  await run(30);
  assert.ok(server.measurements.size >= 3);
  assert.deepEqual(fs.readdirSync(file('buffer')), []);
});

test('an archived boat stops sending, keeps the token and resumes when restored', async () => {
  await startPaired();
  server.intercept = () => ({ status: 400, code: 'boat_archived' });
  await run(12, (i) => emit(POWER, i));
  assert.deepEqual(app.status, { type: 'error', message: 'The boat is archived in Brimvord' });
  assert.ok(fs.existsSync(file('token')));
  const requests = server.requests.length;
  await run(600, (i) => emit(POWER, i));
  assert.equal(server.requests.length, requests);

  server.intercept = () => undefined;
  await skip(3600, 60);
  await run(20, (i) => emit(POWER, i));
  assert.match(lastStatus(), /^Connected/);
  assert.ok(server.measurements.size > 0);
});

test('5xx and 429 are retried with growing delays and the same batch', async () => {
  await startPaired();
  const bodies = [];
  server.intercept = ({ path: p, body }) => {
    if (p !== '/v1/ingest') return undefined;
    bodies.push({ at: clock.mono, body: body.toString() });
    return { status: bodies.length % 2 ? 503 : 429, code: 'try_later' };
  };
  await run(11, () => emit(POWER, 1));
  await run(120);
  assert.ok(bodies.length >= 6 && bodies.length <= 9, String(bodies.length));
  assert.equal(new Set(bodies.map((b) => b.body)).size, 1);
  const gaps = bodies.slice(1).map((b, i) => b.at - bodies[i].at);
  assert.ok(gaps.at(-1) >= 32_000, String(gaps));
  assert.match(lastStatus(), /^No contact with Brimvord – storing locally \(\d+ measurements?\)$/);

  server.intercept = () => undefined;
  await run(130);
  assert.equal(server.batches[0].batch_id, JSON.parse(bodies[0].body).batch_id);
  assert.equal(server.duplicates, 0);
});

test('Retry-After is respected', async () => {
  await startPaired();
  let attempts = 0;
  server.intercept = ({ path: p }) =>
    p === '/v1/ingest' && ++attempts
      ? { status: 429, code: 'rate_limited', headers: { 'retry-after': '100' } }
      : undefined;
  await run(11, () => emit(POWER, 1));
  assert.equal(attempts, 1);
  await run(85);
  assert.equal(attempts, 1);
  await run(20);
  assert.equal(attempts, 2);
});

test('400 is not retried, is logged without content and counted as dropped', async () => {
  await startPaired();
  let refused = 0;
  server.intercept = ({ path: p }) =>
    p === '/v1/ingest' && refused++ === 0 ? { status: 400, code: 'invalid_request' } : undefined;
  await run(30, () => emit(POWER, 987654));
  assert.equal(server.dropped.length, 1);
  assert.equal(server.dropped[0].count, 1);
  const logged = app.errors.join('\n');
  assert.match(logged, /Batch dropped: 400 invalid_request/);
  assert.ok(!logged.includes('987654'));
});

test('413 splits the batch until it fits', async () => {
  await startPaired();
  server.intercept = ({ path: p, body }) =>
    p === '/v1/ingest' && JSON.parse(body).measurements.length > 2
      ? { status: 413, code: 'too_large' }
      : undefined;
  for (let i = 0; i < 7; i++) {
    clock.advance(1);
    emit(SHORE, i % 2 === 0);
  }
  await run(20);
  assert.equal(server.measurements.size, 7);
  assert.equal(server.dropped.length, 0);
});

test('an outage is written to disk late and rarely, and everything arrives afterwards', async () => {
  await startPaired();
  await run(20, (i) => emit(POWER, i));
  server.intercept = () => ({ hangUp: true });
  let writes = 0;
  let known = new Set();
  let sent = 0;
  await run(3600, (i) => {
    emit(POWER, i);
    if (i < 500) assert.deepEqual(fs.readdirSync(file('buffer')), [], `second ${i}`);
    const names = new Set(fs.readdirSync(file('buffer')));
    writes += [...names].filter((name) => !known.has(name)).length;
    known = names;
    sent = i;
  });
  assert.equal(sent, 3599);
  assert.ok(writes >= 5 && writes <= 14, `${writes} files in an hour`);
  assert.match(lastStatus(), /storing locally \(3\d\d measurements\)/);

  // A power cut: the process is gone without a chance to save anything.
  const copy = fs.mkdtempSync(path.join(app.dataDir, '..', 'brimvord-test-'));
  fs.cpSync(app.dataDir, copy, { recursive: true });
  agent.stop();
  app.remove();
  app.dataDir = copy;

  server.intercept = () => undefined;
  start();
  await run(60);
  assert.ok(server.measurements.size >= 290, String(server.measurements.size));
  assert.deepEqual(fs.readdirSync(file('buffer')), []);
});

test('a clean stop during an outage loses nothing', async () => {
  await startPaired();
  await run(5);
  server.intercept = () => ({ hangUp: true });
  await run(100, (i) => emit(POWER, i));
  agent.stop();
  server.intercept = () => undefined;
  start();
  await run(20);
  assert.ok(server.measurements.size >= 10);
});

test('collection continues after a restart without contact', async () => {
  await startPaired();
  await run(5);
  agent.stop();
  server.intercept = () => ({ hangUp: true });
  start();
  assert.deepEqual(app.subscribed.sort(), [SHORE.path, POWER.path].sort());
  await run(60, (i) => emit(POWER, i));
  assert.match(lastStatus(), /storing locally \([67] measurements\)/);
});

test('an outage of more than 7 days reports what was lost', async () => {
  await startPaired();
  await run(5);
  server.intercept = () => ({ hangUp: true });
  const firstLost = clock.wall;
  await skip(9 * DAY, 600, (i) => emit(POWER, i));
  server.intercept = () => undefined;
  await skip(1200, 10);
  // Each batch written after the limit was reached carries the losses since the one before.
  const count = server.dropped.reduce((sum, d) => sum + d.count, 0);
  const since = server.dropped.map((d) => d.since).sort()[0];
  assert.ok(Math.abs(count - 2 * 144) <= 5, String(count));
  assert.ok(Date.parse(since) - firstLost <= 1_200_000);
  const oldest = Math.min(...[...server.measurements.values()].map((m) => Date.parse(m.ts)));
  assert.ok(clock.wall - oldest <= 7 * DAY * 1000 + 3_600_000);
});

test('the catalog has metadata and is sent at start and when something changes', async () => {
  app.metadata[POWER.path] = { units: 'W', description: 'Battery power' };
  await startPaired();
  emit(POWER, 100);
  app.emit('tanks.fuel.0.currentLevel', 0.5, timestamp(), 'venus.tank.20');
  const tank = app.getSelfPath('tanks.fuel.0.currentLevel');
  tank.meta = {
    displayName: 'Diesel',
    zones: [{ upper: 0.1, state: 'alarm', message: 'Low' }, { state: 'unknown' }],
  };
  app.vessels['urn:mrn:imo:mmsi:123456789'] = {
    navigation: { speedOverGround: { value: 5, $source: 'ais', timestamp: timestamp() } },
  };
  await run(30);
  assert.equal(server.count('/v1/catalog'), 1);
  assert.equal(server.catalog.size, 2, 'only the own vessel');
  const { ts: _ts, ...power } = server.catalog.get(`${POWER.path} ${POWER.source}`);
  assert.deepEqual(power, { ...POWER, units: 'W', description: 'Battery power', value: 100 });
  const sent = server.catalog.get('tanks.fuel.0.currentLevel venus.tank.20');
  assert.equal(sent.displayName, 'Diesel');
  assert.deepEqual(sent.zones, [{ upper: 0.1, state: 'alarm', message: 'Low' }]);

  await run(600, (i) => emit(POWER, i));
  assert.equal(server.count('/v1/catalog'), 1, 'new values alone do not matter');
  emit(SHORE, true);
  await run(61);
  assert.equal(server.count('/v1/catalog'), 2);
  tank.meta.displayName = 'Main tank';
  await run(61);
  assert.equal(server.count('/v1/catalog'), 3);
  assert.equal(
    server.catalog.get('tanks.fuel.0.currentLevel venus.tank.20').displayName,
    'Main tank',
  );
});

test('a catalog that does not get through is shown with the next attempt', async () => {
  server.config.signals = [];
  server.intercept = ({ path: p }) =>
    p === '/v1/catalog' ? { status: 503, headers: { 'retry-after': '120' } } : undefined;
  await startPaired();
  await run(30, () => emit(POWER, 1));
  assert.equal(server.count('/v1/catalog', 503), 1);
  assert.equal(app.status.type, 'error');
  const [, shown] = /^Could not send catalog – retrying at (\d\d:\d\d:\d\d) \S+$/.exec(
    lastStatus(),
  );

  server.intercept = () => undefined;
  let sentAt;
  await run(120, () => {
    emit(POWER, 1);
    if (!sentAt && server.count('/v1/catalog', 200)) sentAt = clock.wall - 1000;
  });
  assert.equal(shown, new Date(sentAt).toLocaleTimeString('en-GB'));
  assert.equal(app.status.type, 'status');
  assert.match(lastStatus(), /^Connected – no signals selected in Brimvord\. /);
});

test('a failed preview is not shown as a failed catalog after the preview', async () => {
  await startPaired();
  await run(30, () => emit(POWER, 1));
  const until = new Date(Date.now() + 60_000).toISOString();
  server.setConfig({ preview: { active: true, until } });
  server.intercept = ({ path: p }) => (p === '/v1/catalog' ? { status: 503 } : undefined);
  await run(40, (i) => emit(POWER, i));
  assert.match(lastStatus(), /^Could not send catalog/);
  server.setConfig({ preview: { active: false } });
  await run(120, (i) => emit(POWER, i));
  assert.match(lastStatus(), /^Connected – last sent/);
});

test('a catalog the server refuses is shown until the next full update', async () => {
  await startPaired();
  server.intercept = ({ path: p }) => (p === '/v1/catalog' ? { status: 400 } : undefined);
  await run(30, () => emit(POWER, 1));
  assert.equal(app.status.type, 'error');
  assert.match(lastStatus(), /did not accept the whole catalog/);
  server.intercept = () => undefined;
  await skip(DAY + 120, 60, () => emit(POWER, 1));
  assert.match(lastStatus(), /^Connected/);
  assert.equal(server.count('/v1/catalog'), 2);
});

test('a large catalog is sent in parts, and only the missing parts are sent again', async () => {
  for (let i = 0; i < 450; i++) app.emit(`test.signal${i}.reading`, i, timestamp(), 'x');
  const sizes = [];
  let failed = false;
  server.intercept = ({ path: p, body }) => {
    if (p !== '/v1/catalog') return undefined;
    sizes.push(JSON.parse(body.toString('utf8')).signals.length);
    if (sizes.length !== 2 || failed) return undefined;
    failed = true;
    return { status: 503 };
  };
  await startPaired();
  await run(40);
  assert.deepEqual(sizes, [200, 200, 200, 50]);
  assert.equal(server.catalog.size, 450);
});

test('every source of a path is in the catalog', async () => {
  await startPaired();
  emit(POWER, 100);
  app.getSelfPath(POWER.path).values = {
    [POWER.source]: { value: 100, timestamp: timestamp() },
    'n2k.35': { value: 98, timestamp: timestamp() },
  };
  await run(30);
  assert.deepEqual([...server.catalog.keys()].sort(), [
    `${POWER.path} n2k.35`,
    `${POWER.path} ${POWER.source}`,
  ]);
});

test('a preview sends all signals every few seconds until it ends', async () => {
  await startPaired();
  await run(30, () => emit(POWER, 1));
  const until = new Date(Date.now() + 60_000).toISOString();
  server.setConfig({ preview: { active: true, until } });
  await run(30);
  const before = server.count('/v1/catalog');
  await run(30, (i) => {
    emit(POWER, i);
    app.emit('environment.depth.belowKeel', i, timestamp(), 'n2k.35');
  });
  const during = server.count('/v1/catalog') - before;
  assert.ok(during >= 5 && during <= 7, String(during));
  assert.ok(server.catalog.get('environment.depth.belowKeel n2k.35').value > 20);
  assert.ok(![...server.measurements.keys()].some((key) => key.includes('belowKeel')));

  server.setConfig({ preview: { active: false } });
  await run(61, (i) => emit(POWER, i));
  const after = server.count('/v1/catalog');
  await run(50, (i) => emit(POWER, i));
  assert.equal(server.count('/v1/catalog'), after);
});

test('a preview ends by itself when contact is lost', async () => {
  await startPaired();
  await run(25, () => emit(POWER, 1));
  const until = new Date(Date.now() + 40_000).toISOString();
  server.setConfig({ preview: { active: true, until } });
  await run(30);
  let attempts = 0;
  server.intercept = ({ path: p }) => (p === '/v1/config' ? { status: 503 } : void attempts++);
  await run(60, (i) => emit(POWER, i));
  attempts = 0;
  server.requests = [];
  await run(30, (i) => emit(POWER, i));
  assert.equal(server.count('/v1/catalog'), 0);
});

test('the config may move the plugin to a new address, which must answer first', async () => {
  const other = await new ContractServer().start();
  try {
    await startPaired();
    agent.stop();
    // Without an override, start from an address stored earlier.
    const stateFile = file('state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, apiUrl: server.url }));
    start({ advanced: {} });

    server.setConfig({ api_url: 'https://localhost:1/nothing-here' });
    await run(5);
    assert.ok(server.count('/v1/config') >= 2);
    assert.equal(other.requests.length, 0);

    server.setConfig({ api_url: other.url });
    await run(31);
    const requests = server.requests.length;
    await run(60, () => emit(SHORE, true));
    assert.equal(server.requests.length, requests, 'the old address is no longer used');
    assert.ok(other.requests.length >= 3);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).apiUrl, other.url);
    assert.deepEqual(other.violations, []);
  } finally {
    await other.stop();
  }
});

test('requests are compressed and follow the contract', async () => {
  await startPaired();
  for (let i = 0; i < 50; i++) app.emit(`test.signal${i}.reading`, i, timestamp(), 'x');
  await run(30);
  const catalog = server.requests.find((r) => r.path === '/v1/catalog');
  assert.ok(catalog.gzip);
  assert.ok(catalog.bytes < 1500, String(catalog.bytes));
});

// --- Notifications ----------------------------------------------------------

const BATTERY = { path: 'notifications.electrical.batteries.1.lowBattery', source: 'battery.1' };
const BILGE = { path: 'notifications.bilge.high', source: 'bilge.1' };
const ALARM = { state: 'alarm', message: 'Battery low', method: ['visual', 'sound'] };
const NORMAL = { state: 'normal', message: 'Battery OK', method: [] };
const REMOVED = { state: null, message: '', method: [] };

const support = (notifications) => server.setConfig({ features: { notifications } });
const received = () => server.notifications.map(({ path: p, state }) => [p, state]);

test('notifications are not sent unless the portal supports them', async () => {
  emit(BATTERY, ALARM);
  await startPaired();
  await run(40);
  assert.match(lastStatus(), /Notifications: not supported by Brimvord yet$/);
  support(false);
  await run(40, (i) => emit(BATTERY, { ...ALARM, message: String(i) }));
  assert.equal(server.count('/v1/notifications'), 0);
  assert.deepEqual(app.subscribed.sort(), [SHORE.path, POWER.path].sort());

  support(true);
  await run(40);
  assert.equal(server.notifications.length, 1, 'only how it is now');
  assert.equal(server.notifications[0].message, '39');
  support(false);
  await run(31);
  emit(BATTERY, NORMAL);
  await run(10);
  assert.equal(server.notifications.length, 1);
});

test('notifications are not sent when the setting is off', async () => {
  support(true);
  emit(BATTERY, ALARM);
  start({ pairingCode: server.code, sendNotifications: false });
  await run(40, () => emit(BILGE, ALARM));
  assert.equal(server.count('/v1/notifications'), 0);
  assert.match(lastStatus(), /Notifications: turned off in the settings$/);
  assert.equal(app.savedOptions.sendNotifications, false);
});

test('all active notifications are sent at startup, and again after a restart', async () => {
  support(true);
  const ts = timestamp();
  emit(BATTERY, ALARM);
  emit({ ...BATTERY, path: 'notifications.navigation.anchor' }, NORMAL);
  emit({ ...BATTERY, path: 'notifications.mob' }, null);
  clock.advance(60_000);
  await startPaired();
  await run(5);
  assert.deepEqual(server.notifications, [{ ...BATTERY, ...ALARM, ts }]);
  agent.stop();
  start();
  await run(5);
  assert.deepEqual(server.notifications, [
    { ...BATTERY, ...ALARM, ts },
    { ...BATTERY, ...ALARM, ts },
  ]);
});

test('a change is sent once, at the next tick', async () => {
  support(true);
  await startPaired();
  emit(BATTERY, ALARM);
  await run(1);
  assert.equal(server.notifications.length, 1);
  await run(20, () => emit(BATTERY, { ...ALARM, method: ['sound', 'visual'] }));
  assert.equal(server.notifications.length, 1);
  emit(BATTERY, { ...ALARM, method: ['visual'] });
  await run(1);
  emit(BATTERY, { ...ALARM, method: ['visual'], message: 'Very low' });
  await run(1);
  emit(BATTERY, NORMAL);
  await run(6);
  assert.deepEqual(
    server.notifications.slice(1).map(({ state, message, method }) => [state, message, method]),
    [
      ['alarm', 'Battery low', ['visual']],
      ['alarm', 'Very low', ['visual']],
      ['normal', 'Battery OK', []],
    ],
  );
  assert.match(lastStatus(), /Notifications: 4 sent in the last hour$/);
  await run(3600);
  assert.match(lastStatus(), /Notifications: 0 sent in the last hour$/);
});

test('a removed notification is sent with state null', async () => {
  support(true);
  await startPaired();
  for (const removed of [null, { state: 'normal', message: '', method: [], id: 'x' }]) {
    server.notifications = [];
    emit(BATTERY, ALARM);
    await run(1);
    emit(BATTERY, removed);
    await run(1);
    emit(BATTERY, removed);
    await run(1);
    assert.deepEqual(received(), [
      [BATTERY.path, 'alarm'],
      [BATTERY.path, null],
    ]);
    const { path: _path, source: _source, ts: _ts, ...content } = server.notifications[1];
    assert.deepEqual(content, REMOVED);
  }
});

test('a notification that is changed in place by Signal K is still seen as changed', async () => {
  support(true);
  await startPaired();
  const value = { ...ALARM };
  emit(BATTERY, value);
  value.state = 'warn';
  emit(BATTERY, value);
  await run(1);
  assert.deepEqual(
    received().map(([, state]) => state),
    ['alarm', 'warn'],
  );
});

test('a notification that is gone after a restart of Signal K is sent as removed', async () => {
  support(true);
  await startPaired();
  emit(BATTERY, ALARM);
  emit(BILGE, ALARM);
  await run(2);
  agent.stop();
  server.notifications = [];
  app.vessels[app.selfId] = {};
  start();
  await run(60);
  emit(BILGE, ALARM);
  await run(200);
  assert.deepEqual(received(), [[BILGE.path, 'alarm']]);
  await run(60);
  assert.deepEqual(received(), [
    [BILGE.path, 'alarm'],
    [BATTERY.path, null],
  ]);
});

test('a notification that flutters is limited, and ends with its last content', async () => {
  support(true);
  await startPaired();
  await run(50, (i) => emit(BATTERY, { ...ALARM, message: `Value ${i}` }));
  assert.equal(server.notifications.length, 20);
  await run(20);
  assert.equal(server.notifications.length, 21);
  assert.equal(server.notifications[20].message, 'Value 49');
});

test('values that are not notifications, and other vessels, are ignored', async () => {
  support(true);
  await startPaired();
  const { onDelta } = app.subscriptions.find(({ paths }) => paths[0] === 'notifications.*');
  const delta = app.toDelta(BATTERY.path, { value: ALARM, $source: 'x', timestamp: timestamp() });
  onDelta({ ...delta, context: 'vessels.urn:mrn:imo:mmsi:123456789' });
  emit(BATTERY, 'text');
  emit(BATTERY, { state: 'unknown' });
  emit({ ...BATTERY, path: 'notifications.not valid' }, ALARM);
  await run(3);
  emit(BILGE, { state: 'warn', message: 'x'.repeat(2000), method: 'visual' });
  await run(1);
  assert.equal(server.notifications.length, 1);
  assert.equal(server.notifications[0].message.length, 1024);
  assert.deepEqual(server.notifications[0].method, []);
});

test('notifications are retried with the same batch, and do not hold back measurements', async () => {
  support(true);
  await startPaired();
  const bodies = [];
  server.intercept = ({ path: p, body }) =>
    p === '/v1/notifications' && bodies.push(body.toString())
      ? { status: 503, code: 'try_later' }
      : undefined;
  emit(BATTERY, ALARM);
  await run(60, (i) => emit(POWER, i));
  assert.ok(bodies.length >= 4 && bodies.length <= 8, String(bodies.length));
  assert.equal(new Set(bodies).size, 1);
  assert.ok(server.measurements.size >= 5);
  assert.match(lastStatus(), /Notifications: could not be sent, trying again$/);
  server.intercept = () => undefined;
  await run(70);
  assert.deepEqual(received(), [[BATTERY.path, 'alarm']]);
});

test('notifications from an outage survive a restart', async () => {
  support(true);
  await startPaired();
  await run(2);
  server.intercept = () => ({ hangUp: true });
  emit(BATTERY, ALARM);
  await run(700);
  assert.equal(fs.readdirSync(file('buffer-notifications')).length, 1);
  emit(BATTERY, NORMAL);
  await run(5);
  agent.stop();
  server.intercept = () => undefined;
  start();
  await run(10);
  const sent = server.notifications.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  assert.deepEqual(
    sent.map(({ state }) => state),
    ['alarm', 'normal'],
  );
  assert.deepEqual(fs.readdirSync(file('buffer-notifications')), []);
});

test('after an outage of more than 7 days the active notifications are sent again', async () => {
  support(true);
  await startPaired();
  await run(2);
  server.intercept = () => ({ hangUp: true });
  emit(BATTERY, ALARM);
  await skip(9 * DAY, 600);
  server.intercept = () => undefined;
  await skip(1200, 10);
  assert.deepEqual(received(), [[BATTERY.path, 'alarm']]);
  assert.equal(server.droppedNotifications.length, 1);
  assert.deepEqual(server.dropped, []);
});

test('notifications refused with 400 are not sent again', async () => {
  support(true);
  await startPaired();
  server.intercept = ({ path: p }) =>
    p === '/v1/notifications' ? { status: 400, code: 'invalid_request' } : undefined;
  emit(BATTERY, ALARM);
  await run(120, () => emit(BATTERY, ALARM));
  assert.equal(server.count('/v1/notifications'), 1);
  assert.match(app.errors.join(), /Notifications dropped: 400 invalid_request/);
  assert.ok(!app.errors.join().includes('Battery low'));
  server.intercept = () => undefined;
  emit(BATTERY, NORMAL);
  await run(2);
  assert.deepEqual(received(), [[BATTERY.path, 'normal']]);
  assert.equal(server.droppedNotifications[0].count, 1);
});
