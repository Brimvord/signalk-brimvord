'use strict';

// Writes a log of a boat with a Victron system in the multiplexed format that
// Signal K records and plays back: "<milliseconds>;I;<delta>". The log is
// realistic, not recorded on a real boat, and is the same every time. NMEA 2000
// data comes from the real recording that is part of Signal K Server.

const fs = require('node:fs');

const START = Date.parse('2026-06-01T12:00:00Z');
const BATTERY = 'venus.com.victronenergy.battery.279';
const MULTIPLUS = 'venus.com.victronenergy.vebus.276';
const SOLAR = 'venus.com.victronenergy.solarcharger.278';
const TANK = 'venus.com.victronenergy.tank';
const TEMPERATURE = 'venus.com.victronenergy.temperature';
const GPS = 'venus.com.victronenergy.gps.100';

const round = (value, digits = 3) => Number(value.toFixed(digits));

/** The values that have a new measurement in second `s`: [source, path, value]. */
function second(s) {
  const load = 180 + 60 * Math.sin(s / 7) + (s % 20 < 5 ? 900 : 0);
  const volts = 26.4 - load / 5000;
  const rows = [
    [BATTERY, 'electrical.batteries.279.voltage', round(volts, 2)],
    [BATTERY, 'electrical.batteries.279.current', round(-load / volts, 1)],
    [BATTERY, 'electrical.batteries.279.power', round(-load, 0)],
    [MULTIPLUS, 'electrical.inverters.276.acout.power', round(load * 0.93, 0)],
    [SOLAR, 'electrical.solar.278.panelPower', round(320 + 15 * Math.sin(s / 11), 0)],
  ];
  if (s % 5 === 0) {
    rows.push(
      [BATTERY, 'electrical.batteries.279.capacity.stateOfCharge', round(0.87 - s / 60000, 3)],
      [`${TANK}.20`, 'tanks.fuel.0.currentLevel', round(0.62 + 0.002 * Math.sin(s / 3), 4)],
      [`${TANK}.21`, 'tanks.freshWater.0.currentLevel', round(0.8 - (s % 60) / 400, 4)],
      [`${TEMPERATURE}.24`, 'environment.inside.temperature', round(291.2 + 0.05 * Math.sin(s), 2)],
      [`${TEMPERATURE}.25`, 'environment.inside.engineRoom.temperature', round(301 + s / 30, 2)],
      // At the quay, with the usual noise in the GPS position.
      [
        GPS,
        'navigation.position',
        { latitude: round(59.9075 + (s % 3) * 1e-5, 6), longitude: round(10.7258, 6) },
      ],
    );
  }
  if (s % 20 === 0) {
    const connected = s % 40 === 0;
    rows.push(
      [MULTIPLUS, 'electrical.ac.shore.connected', connected],
      [MULTIPLUS, 'electrical.chargers.276.chargingMode', connected ? 'bulk' : 'off'],
      [MULTIPLUS, 'electrical.inverters.276.acState.errorCode', null],
    );
  }
  return rows;
}

const META = [
  {
    path: 'electrical.batteries.279.capacity.stateOfCharge',
    value: {
      units: 'ratio',
      displayName: 'House battery',
      zones: [
        { upper: 0.2, state: 'alarm', message: 'Battery critically low' },
        { lower: 0.2, upper: 0.4, state: 'warn' },
      ],
    },
  },
  {
    path: 'electrical.ac.shore.connected',
    value: { displayName: 'Shore power', description: 'Shore power is connected' },
  },
];

function writeVictronLog(file, seconds) {
  const lines = [];
  const add = (ms, delta) => lines.push(`${START + ms};I;${JSON.stringify(delta)}`);
  add(0, { updates: [{ $source: BATTERY, meta: META }] });
  for (let s = 0; s < seconds; s++) {
    const bySource = new Map();
    for (const [source, path, value] of second(s)) {
      if (!bySource.has(source)) bySource.set(source, []);
      bySource.get(source).push({ path, value });
    }
    for (const [$source, values] of bySource) add(s * 1000, { updates: [{ $source, values }] });
    // Another vessel received over AIS. It must never be sent.
    add(s * 1000, {
      context: 'vessels.urn:mrn:imo:mmsi:123456789',
      updates: [{ $source: 'ais.AI', values: [{ path: 'navigation.speedOverGround', value: 5 }] }],
    });
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

module.exports = { writeVictronLog };
