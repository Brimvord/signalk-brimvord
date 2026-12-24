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
  subscribed = [];

  constructor() {
    this.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brimvord-test-'));
    this.subscriptionmanager = {
      subscribe: (command, unsubscribes, _onError, onDelta) => {
        this.subscribed = command.subscribe.map((s) => s.path);
        this.onDelta = onDelta;
        unsubscribes.push(() => {
          this.subscribed = [];
          this.onDelta = undefined;
        });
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

  get status() {
    return this.statuses.at(-1);
  }

  /** Stores a value like Signal K does and passes it to a matching subscription. */
  emit(valuePath, value, timestamp, source = 'test.1') {
    const keys = valuePath.split('.');
    let node = this.vessels[SELF_ID];
    for (const key of keys) node = node[key] ??= {};
    Object.assign(node, { value, $source: source, timestamp });
    if (!this.subscribed.includes(valuePath)) return;
    this.onDelta({
      context: this.selfContext,
      updates: [{ $source: source, timestamp, values: [{ path: valuePath, value }] }],
    });
  }

  remove() {
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}

module.exports = { FakeApp, FakeClock, SELF_ID };
