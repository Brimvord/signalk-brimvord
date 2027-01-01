'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SELF_ID = 'urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000001';

/** A clock that only moves when told to. */
class FakeClock {
  wall = Date.parse('2026-12-21T10:00:00Z');
  mono = 1_000_000;
  now = () => this.wall;
  monotonic = () => this.mono;
  advance(ms) {
    this.wall += ms;
    this.mono += ms;
  }
}

/** Whether a subscription covers a path. A path can end with a wildcard. */
const matches = ({ paths }, valuePath) =>
  paths.some((p) => (p.endsWith('*') ? valuePath.startsWith(p.slice(0, -1)) : p === valuePath));

/** Every [path, node] with a value. */
function* leaves(node, parent = '') {
  for (const [key, child] of Object.entries(node)) {
    if (typeof child !== 'object' || child === null || key === 'value' || key === 'meta') continue;
    if (child.$source) yield [parent + key, child];
    yield* leaves(child, `${parent}${key}.`);
  }
}

/** The parts of the Signal K server that the plugin uses. */
class FakeApp {
  selfId = SELF_ID;
  selfContext = `vessels.${SELF_ID}`;
  config = { version: '2.27.0' };
  vessels = { [SELF_ID]: {} };
  metadata = {};
  statuses = [];
  errors = [];
  debugs = [];
  subscriptions = [];

  constructor() {
    this.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brimvord-test-'));
    this.subscriptionmanager = {
      subscribe: (command, unsubscribes, _onError, onDelta) => {
        const subscription = { paths: command.subscribe.map((s) => s.path), onDelta };
        this.subscriptions.push(subscription);
        unsubscribes.push(() => {
          this.subscriptions = this.subscriptions.filter((other) => other !== subscription);
        });
        // Signal K starts by passing on the values it has.
        for (const [valuePath, node] of leaves(this.vessels[SELF_ID])) {
          if (matches(subscription, valuePath)) onDelta(this.toDelta(valuePath, node));
        }
      },
    };
  }

  getDataDirPath = () => this.dataDir;
  getPath = (p) => (p === 'vessels' ? this.vessels : undefined);
  getSelfPath = (p) => p.split('.').reduce((node, key) => node?.[key], this.vessels[SELF_ID]);
  getMetadata = (p) => this.metadata[p.replace('vessels.self.', '')];
  savePluginOptions = (options, callback) => {
    this.savedOptions = options;
    callback(null);
  };
  setPluginStatus = (message) => this.statuses.push({ type: 'status', message });
  setPluginError = (message) => this.statuses.push({ type: 'error', message });
  error = (message) => this.errors.push(message);
  debug = (message) => this.debugs.push(message);

  /** The paths subscribed to. */
  get subscribed() {
    return this.subscriptions.flatMap(({ paths }) => paths);
  }

  get status() {
    return this.statuses.at(-1);
  }

  /** Stores a value like Signal K does and passes it to a matching subscription. */
  emit(valuePath, value, timestamp, source = 'test.1') {
    const keys = valuePath.split('.');
    let node = this.vessels[SELF_ID];
    for (const key of keys) node = node[key] ??= {};
    Object.assign(node, { value, $source: source, timestamp });
    for (const subscription of this.subscriptions) {
      if (matches(subscription, valuePath)) subscription.onDelta(this.toDelta(valuePath, node));
    }
  }

  toDelta(valuePath, { value, $source, timestamp }) {
    return {
      context: this.selfContext,
      updates: [{ $source, timestamp, values: [{ path: valuePath, value }] }],
    };
  }

  remove() {
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}

module.exports = { FakeApp, FakeClock, SELF_ID };
