'use strict';

// Measures what the plugin costs: runs two Signal K servers with the same data
// side by side, one with the plugin and one without, and compares them. The
// middle third is an outage, so buffering is included.
//
//   node integration/measure.js [minutes]

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { ContractServer } = require('../test/helpers/contract-server');
const { SignalKServer } = require('./lib/signalk-server');

const minutes = Number(process.argv[2] ?? 15);
const CLOCK_TICKS = 100;

function usage(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  const rss = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  return {
    cpu: (Number(stat[11]) + Number(stat[12])) / CLOCK_TICKS,
    rss: Number(rss[1]) / 1024,
  };
}

const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function dataSize(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
}

async function main() {
  const api = await new ContractServer().start();
  const servers = {
    without: new SignalKServer({ enabled: false, configuration: {} }),
    with: new SignalKServer({
      configuration: { pairingCode: api.code, advanced: { apiUrl: api.url } },
    }),
  };
  for (const server of Object.values(servers)) await server.start();
  try {
    while (api.catalog.size === 0) await sleep(1000);
    // Every signal on board is selected, which is more than a real boat would send.
    const signals = [...api.catalog.values()].map(({ path: p, source }) => ({
      path: p,
      source,
      level: 'history',
    }));
    api.setConfig({ signals });
    await sleep(60_000);
    console.log(`${signals.length} signals selected, interval ${api.config.interval_s} s`);

    for (const phase of ['online', 'outage', 'online again']) {
      api.intercept = () => (phase === 'outage' ? { hangUp: true } : undefined);
      const begin = Date.now();
      const requests = api.requests.length;
      const row = {};
      const samples = {};
      for (const [name, server] of Object.entries(servers)) {
        samples[name] = { start: usage(server.process.pid).cpu, rss: [] };
      }
      while (Date.now() - begin < (minutes * 60_000) / 3) {
        await sleep(2000);
        for (const [name, server] of Object.entries(servers)) {
          samples[name].rss.push(usage(server.process.pid).rss);
        }
      }
      const seconds = (Date.now() - begin) / 1000;
      for (const [name, server] of Object.entries(servers)) {
        const cpu = usage(server.process.pid).cpu - samples[name].start;
        row[`cpu % ${name}`] = Number(((cpu / seconds) * 100).toFixed(2));
        row[`rss MB ${name}`] = Math.round(median(samples[name].rss));
      }
      const during = api.requests.slice(requests);
      row['KB sent'] = Math.round(during.reduce((sum, r) => sum + (r.bytes ?? 0), 0) / 1024);
      row['KB on disk'] = Math.round(dataSize(servers.with.dataDir) / 1024);
      console.log(phase, JSON.stringify(row));
    }
    console.log(
      `${api.measurements.size} measurements, ${api.positions.size} positions, ` +
        `${api.duplicates} duplicates, ${api.dropped.length} losses, ` +
        `${api.violations.length} contract violations`,
    );
  } finally {
    for (const server of Object.values(servers)) {
      await server.stop();
      server.remove();
    }
    await api.stop();
  }
}

main();
