// The Kabola heater from the README, and short ways to write measurements.

export const START = Date.parse('2026-01-01T12:00:00Z');
export const POWER = {
  path: 'electrical.inverters.290.acout.power',
  source: 'venus.com.victronenergy.inverter.290',
};

export const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The time `seconds` after START. */
export const at = (seconds) => new Date(START + seconds * 1000).toISOString();

export const measure = (seconds, value, signal = POWER) => ({ ...signal, value, ts: at(seconds) });

export const kabola = ({ id = uuid(1), input = POWER, ...params } = {}) => ({
  id,
  name: 'Kabola',
  kind: 'states',
  inputs: [{ key: 'power', ...input }],
  output: {
    type: 'state',
    states: [
      { key: 'off', label: 'Av' },
      { key: 'circulation', label: 'Sirkulasjon' },
      { key: 'burner', label: 'Brenner' },
    ],
  },
  params: { thresholds: [10, 200], hysteresis: 5, minDurationS: 30, ...params },
});

/** Sends [seconds, value] pairs in one call and returns [seconds, value, previous] per change. */
export function play(engine, series) {
  const measurements = series.map(([seconds, value]) => measure(seconds, value));
  const now = at(Math.max(...series.map(([seconds]) => seconds)));
  return engine
    .update(measurements, now)
    .map(({ ts, value, previous }) => [(Date.parse(ts) - START) / 1000, value, previous]);
}
