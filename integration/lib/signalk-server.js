'use strict';

// Runs a real Signal K server with the packed plugin installed the way the app
// store does it, and data played back from logs.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { writeVictronLog } = require('./victron-log');

const ROOT = path.join(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'integration', 'node_modules', 'signalk-server');
const PLUGIN_ID = 'signalk-brimvord';

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

class SignalKServer {
  log = '';

  /** Creates the configuration directory and installs the plugin in it. */
  constructor({ configuration, enabled = true }) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-test-'));
    this.optionsFile = path.join(this.dir, 'plugin-config-data', `${PLUGIN_ID}.json`);
    this.dataDir = path.join(this.dir, 'plugin-config-data', PLUGIN_ID);
    fs.mkdirSync(path.dirname(this.optionsFile));
    writeVictronLog(path.join(this.dir, 'victron.log'), 600);
    const settings = {
      interfaces: {},
      mdns: false,
      pipedProviders: [
        {
          id: 'victron',
          enabled: true,
          pipeElements: [
            {
              type: 'providers/simple',
              options: {
                type: 'FileStream',
                subOptions: { dataType: 'Multiplexed', filename: 'victron.log' },
              },
            },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(this.dir, 'settings.json'), JSON.stringify(settings));
    fs.writeFileSync(path.join(this.dir, 'package.json'), '{"private":true}');
    fs.writeFileSync(this.optionsFile, JSON.stringify({ enabled, configuration }));
    const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8' });
    const [{ filename }] = JSON.parse(
      npm(['pack', '--json', '--ignore-scripts', '--pack-destination', this.dir], ROOT),
    );
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', `./${filename}`], this.dir);
  }

  async start() {
    this.port = await freePort();
    this.process = spawn(
      process.execPath,
      [path.join(SERVER, 'bin', 'signalk-server'), '--override-timestamps', '--sample-n2k-data'],
      {
        env: { ...process.env, SIGNALK_NODE_CONFIG_DIR: this.dir, PORT: String(this.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const collect = (chunk) => (this.log += chunk);
    this.process.stdout.on('data', collect);
    this.process.stderr.on('data', collect);
    this.exited = new Promise((resolve) => this.process.on('exit', resolve));
  }

  /** Stops the server like the operating system does. */
  async stop() {
    this.process.kill('SIGTERM');
    await this.exited;
  }

  /** The status of the plugin as shown in the admin UI. */
  status() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${this.port}/signalk/v1/stream?serverevents=all&subscribe=none`,
      );
      socket.onerror = () => reject(new Error('no connection to Signal K'));
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(data);
        if (event.type !== 'PROVIDERSTATUS') return;
        socket.close();
        resolve(event.data.find((status) => status.id === PLUGIN_ID)?.message);
      };
    });
  }

  /** Waits for a condition, and fails with the server log if it never holds. */
  async until(what, condition, seconds = 60) {
    const deadline = Date.now() + seconds * 1000;
    while (!(await condition())) {
      if (Date.now() > deadline) assert.fail(`Timeout: ${what}\n${this.log}`);
      await sleep(200);
    }
  }

  untilStatus(expected) {
    return this.until(`status ${expected}`, async () => expected.test(await this.status()));
  }

  /** Sets a value on the own vessel, like a device on board. */
  sendValue(valuePath, value) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${this.port}/signalk/v1/stream?subscribe=none`);
      socket.onerror = () => reject(new Error('no connection to Signal K'));
      socket.onclose = () => resolve();
      // The server says hello when it is ready.
      socket.onmessage = () => {
        const $source = 'test.1';
        const updates = [{ $source, values: [{ path: valuePath, value }] }];
        socket.send(JSON.stringify({ context: 'vessels.self', updates }));
        socket.close();
      };
    });
  }

  async savePluginConfig(configuration) {
    await fetch(`http://127.0.0.1:${this.port}/skServer/plugins/${PLUGIN_ID}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, configuration }),
    });
  }

  remove() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

module.exports = { SignalKServer };
