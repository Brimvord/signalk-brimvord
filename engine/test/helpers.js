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

const define = (kind, output, id, inputs, params) => ({
  id: uuid(id),
  name: kind,
  kind,
  inputs: Object.entries(inputs).map(([key, input]) => ({ key, ...input })),
  output,
  params,
});

/** A signal for tests. */
export const signal = (name) => ({ path: `test.${name}`, source: 'test' });

/** Short ways to write definitions. `inputs` is { key: signal or { computedId } }. */
export const logic = (id, inputs, conditions, { combine = 'all', ...delays } = {}) =>
  define('logic', { type: 'boolean' }, id, inputs, {
    combine,
    conditions,
    ...(Object.keys(delays).length > 0 ? delays : { minDurationS: 0 }),
  });
export const sum = (id, inputs) => define('sum', { type: 'number', unit: 'l' }, id, inputs, {});
export const difference = (id, inputs) =>
  define('difference', { type: 'number', unit: 'K' }, id, inputs, {});
export const numberExpression = (id, inputs, expression) =>
  define('expression', { type: 'number', unit: '' }, id, inputs, { expression });
export const booleanExpression = (id, inputs, expression, delays = { minDurationS: 0 }) =>
  define('expression', { type: 'boolean' }, id, inputs, { expression, ...delays });

/** The kinds that depend on time have one input. */
const timed = (kind, unit) => (id, input, params) =>
  define(kind, { type: 'number', unit }, id, { input }, params);
export const duration = timed('duration', 's');
export const timeSince = timed('time_since', 's');
export const count = timed('count', '');
export const energy = timed('energy', 'J');

/** Random whole numbers below `limit`, and the same ones for the same seed. */
export function randomizer(seed) {
  return (limit) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % limit;
  };
}
