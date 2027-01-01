// The kinds that depend on time: duration, time_since, count and energy.
//
// A measurement tells what happened until then, and that is added to the saved
// state. When time passes without one, the value is calculated as if nothing has
// changed since, for at most maxGapS, and nothing is added. Measurements that were
// delayed are therefore still counted at the time they were made.

import type { Calendar } from '../time-zone.ts';
import type {
  CountDefinition,
  DurationDefinition,
  EnergyDefinition,
  Json,
  Period,
  TimeSinceDefinition,
  Value,
} from '../types.ts';
import type { AnyDefinition, Issue, Kind, Step } from './kind.ts';
import { advance, createWindow, total, type Window } from './window.ts';

const DEFAULT_OUTPUT_INTERVAL_S = 60;
const DEFAULT_MAX_GAP_S = 600;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The longer since the last measurement, the less often the value is calculated: at
 * most once per this part of that time. It limits how many values the engine has to
 * remember in order to correct them, to about 300 in a week.
 */
const INTERVAL_PER_AGE = 1 / 50;

type TimedDefinition = AnyDefinition & {
  params: { period?: Period; outputIntervalS?: number; maxGapS?: number };
};

/** How long a measurement is used when there is no newer one. */
const maxGapMs = ({ maxGapS = DEFAULT_MAX_GAP_S }: TimedDefinition['params']) =>
  Math.round(maxGapS * 1000);

interface Reading {
  value: number | null;
  unknownMs: number;
}

interface Time {
  /** The start of the period. */
  from: number;
  /** The input has been handled until here. */
  reached: number;
  /** When the last measurement is too old to be used. */
  knownUntil: number;
  ts: number;
}

interface Memory<Data> {
  data: Data;
  /** The input has been handled until here. */
  reached: number;
  /** The last measurement. Before `reached` only when the input after it is assumed. */
  measuredAt: number;
  /** When the value was last calculated. null until the first time. */
  outputAt: number | null;
  /** The unknown time that belongs to the value. */
  unknownMs: number;
}

/**
 * Whether to calculate the value: always, and give it also when it is the same
 * (forced), always (now), when the interval has passed (due), or not (never).
 */
type When = 'forced' | 'now' | 'due' | 'never';

/** What is different between the kinds. */
interface Meter<D extends TimedDefinition, Data> {
  accepts: Kind['accepts'];
  check?: Kind<D>['check'];
  signature(definition: D): unknown;
  create(ts: number): Data;
  /** Handles the input at `ts`, and returns whether it changed state. */
  measure(definition: D, data: Data, input: Value, time: Time): boolean;
  /** The value at `ts`, when nothing was measured since `reached`. */
  read(data: Data, time: Time): Reading;
  /** The value is unknown, and not a number, when the last measurement is too old. */
  needsMeasurement?: boolean;
}

function timed<D extends TimedDefinition, Data>(meter: Meter<D, Data>): Kind<D> {
  const timeAt = (definition: D, memory: Memory<Data>, ts: number, calendar: Calendar): Time => ({
    from: periodStart(definition.params.period, ts, calendar),
    reached: memory.reached,
    knownUntil: memory.measuredAt + maxGapMs(definition.params),
    ts,
  });

  /** Gives the changes until `ts`, and the value then if it is time for it. */
  function output(
    definition: D,
    memory: Memory<Data>,
    current: Value,
    ts: number,
    calendar: Calendar,
    when: When,
  ): Step['changes'] {
    const { period, outputIntervalS = DEFAULT_OUTPUT_INTERVAL_S } = definition.params;
    const changes: Step['changes'] = [];
    const set = (value: number | null, unknownMs: number, at: number) => {
      memory.outputAt = at;
      memory.unknownMs = unknownMs;
      if (value !== current || (when === 'forced' && at === ts)) {
        changes.push({ value, ts: at, explanation: explain(memory) });
      }
      current = value;
    };
    const calculate = (at: number) => {
      const { value, unknownMs } = meter.read(
        memory.data,
        timeAt(definition, memory, at, calendar),
      );
      set(value, unknownMs, at);
    };

    if (memory.outputAt !== null) {
      // These do not wait for the interval.
      const midnight = period === 'today' ? calendar.day(memory.outputAt).end : Infinity;
      if (midnight <= ts) set(0, 0, midnight);
      const tooOld = memory.measuredAt + maxGapMs(definition.params);
      if (meter.needsMeasurement && memory.outputAt < tooOld && tooOld <= ts) calculate(tooOld);
    }
    const interval = Math.max(
      Math.round(outputIntervalS * 1000),
      (ts - memory.measuredAt) * INTERVAL_PER_AGE,
    );
    if (
      when === 'forced' ||
      when === 'now' ||
      (when === 'due' && (memory.outputAt === null || ts - memory.outputAt >= interval))
    ) {
      calculate(ts);
    }
    return changes;
  }

  return {
    accepts: meter.accepts,
    check: meter.check ?? (() => []),
    // Another outputIntervalS only affects when the value is calculated.
    signature: (definition) => [meter.signature(definition), maxGapMs(definition.params)],

    step(definition, previous, inputs, ts, { calendar, projected, samples }) {
      const memory = (previous.memory as unknown as Memory<Data> | null) ?? {
        data: meter.create(ts),
        reached: ts,
        measuredAt: ts,
        outputAt: null,
        unknownMs: 0,
      };
      let current = previous.value;
      const changes: Step['changes'] = [];
      const add = (at: number, when: When) => {
        const found = output(definition, memory, current, at, calendar, when);
        changes.push(...found);
        current = found.length > 0 ? found.at(-1)!.value : current;
      };
      // First what the last measurement says about the time before this one.
      for (const sample of samples) if (sample < ts) add(sample, 'forced');
      add(ts - 1, 'never');

      const input = inputs[definition.inputs[0]!.key]!;
      const time = timeAt(definition, memory, ts, calendar);
      const switched = meter.measure(definition, memory.data, input, time);
      memory.reached = ts;
      if (!projected) memory.measuredAt = ts;

      add(ts, samples.at(-1) === ts ? 'forced' : switched ? 'now' : 'due');
      return { changes, memory: memory as unknown as Json };
    },

    sample(definition, { value, memory: saved }, ts, calendar, force) {
      if (saved === null) return { changes: [], memory: null }; // nothing was measured yet
      const memory = { ...(saved as unknown as Memory<Data>) };
      const when = force ? 'forced' : 'due';
      const changes = output(definition, memory, value, ts, calendar, when);
      return { changes, memory: memory as unknown as Json };
    },

    explain: (_definition, _inputs, memory) =>
      memory === null ? undefined : explain(memory as unknown as Memory<Data>),
  };
}

const explain = ({ unknownMs }: { unknownMs: number }) => ({ unknownS: unknownMs / 1000 });

function periodStart(period: Period | undefined, ts: number, calendar: Calendar): number {
  switch (period) {
    case 'today':
      return calendar.day(ts).start;
    case 'last24h':
      return ts - DAY_MS;
    case 'last7d':
      return ts - 7 * DAY_MS;
    case undefined:
      return ts;
  }
}

/** Whether the input is in the state to follow. null is unknown. */
function isOn({ params }: StateDefinition, input: Value): boolean | null {
  return input === null ? null : input === (params.stateKey ?? params.value);
}

type StateDefinition = DurationDefinition | CountDefinition | TimeSinceDefinition;

/** What the kinds that follow a state have in common. */
const followsState = {
  accepts: ['state', 'boolean'],

  check({ inputs: [input], params }: StateDefinition, types: Parameters<Kind['check']>[1]) {
    const type = types.get(input!.key);
    if (type?.type === 'state') {
      if (params.stateKey === undefined) {
        return mismatch('/params/value', 'the input is a state, so use stateKey and not value');
      }
      if (!type.states!.includes(params.stateKey)) {
        const message = `the input has no state "${params.stateKey}", only ${type.states!.join(', ')}`;
        return [{ code: 'unknown_state', path: '/params/stateKey', message } as const];
      }
    }
    if (type?.type === 'boolean' && params.value === undefined) {
      return mismatch(
        '/params/stateKey',
        'the input is true or false, so use value and not stateKey',
      );
    }
    return [];
  },

  signature: ({ params: { stateKey, value, period } }: StateDefinition & TimedDefinition) => [
    stateKey ?? value,
    period ?? null,
  ],
};

const mismatch = (path: string, message: string): Issue[] => [
  { code: 'condition_type', path, message },
];

interface StateData {
  /** Whether the input is in the state. */
  on: boolean | null;
  window: Window;
}

const createStateData = (ts: number): StateData => ({ on: null, window: createWindow(ts) });

/** Moves the window to `ts`, and adds `amount` while the input was known. */
function follow(
  { on, window }: StateData,
  { from, reached, knownUntil, ts }: Time,
  amount: (from: number, to: number) => number,
): void {
  const known = on === null ? reached : Math.min(ts, Math.max(reached, knownUntil));
  advance(window, reached, known, from, amount);
  advance(window, known, ts, from, null);
}

/** The time since `reached` that is in the period, and where the input is still known. */
const knownSince = ({ on }: StateData, { from, reached, knownUntil, ts }: Time) =>
  on === null ? 0 : Math.max(0, Math.min(ts, knownUntil) - Math.max(reached, from));

const unknownTime = ({ from, ts }: Time, knownMs: number) =>
  Math.max(0, Math.round(ts - from - knownMs));

export const duration = timed<DurationDefinition, StateData>({
  ...followsState,
  create: createStateData,
  measure(definition, data, input, time) {
    const { on } = data;
    follow(data, time, (from, to) => (on ? to - from : 0));
    data.on = isOn(definition, input);
    return data.on !== on;
  },
  read(data, time) {
    const { sum, knownMs } = total(data.window, time.from, time.reached);
    const since = knownSince(data, time);
    return {
      value: Math.round(sum + (data.on ? since : 0)) / 1000,
      unknownMs: unknownTime(time, knownMs + since),
    };
  },
});

export const count = timed<CountDefinition, StateData & { lastKnown: boolean | null }>({
  ...followsState,
  create: (ts) => ({ ...createStateData(ts), lastKnown: null }),
  measure(definition, data, input, time) {
    const { on } = data;
    follow(data, time, () => 0);
    data.on = isOn(definition, input);
    // The state was entered only if the input is known to have been in another.
    if (data.on && data.lastKnown === false) data.window.open.sum++;
    data.lastKnown = data.on ?? data.lastKnown;
    return data.on !== on;
  },
  read(data, time) {
    const { sum, knownMs } = total(data.window, time.from, time.reached, true);
    return { value: sum, unknownMs: unknownTime(time, knownMs + knownSince(data, time)) };
  },
});

interface TimeSinceData {
  on: boolean | null;
  /** When the input was last in the state. null until the first time. */
  seenAt: number | null;
  /** The unknown time since then. */
  unknownMs: number;
}

/** `data` at `ts`, when nothing was measured since `reached`. */
function timeSinceAt(data: TimeSinceData, { reached, knownUntil, ts }: Time): TimeSinceData {
  const { on, seenAt, unknownMs } = data;
  const known = on === null ? reached : Math.min(ts, Math.max(reached, knownUntil));
  return on
    ? { on, seenAt: known, unknownMs: ts - known }
    : { on, seenAt, unknownMs: unknownMs + ts - known };
}

export const timeSince = timed<TimeSinceDefinition, TimeSinceData>({
  ...followsState,
  needsMeasurement: true,
  create: () => ({ on: null, seenAt: null, unknownMs: 0 }),
  measure(definition, data, input, time) {
    const { on } = data;
    Object.assign(data, timeSinceAt(data, time), { on: isOn(definition, input) });
    if (data.on) Object.assign(data, { seenAt: time.ts, unknownMs: 0 });
    return data.on !== on;
  },
  read(data, time) {
    const { seenAt, unknownMs } = timeSinceAt(data, time);
    const unknown = seenAt === null || time.ts >= time.knownUntil;
    return { value: unknown ? null : (time.ts - seenAt) / 1000, unknownMs };
  },
});

interface EnergyData {
  power: number | null;
  window: Window;
}

export const energy = timed<EnergyDefinition, EnergyData>({
  accepts: ['number'],
  signature: ({ params: { period } }) => period,
  create: (ts) => ({ power: null, window: createWindow(ts) }),
  measure(_definition, data, input, { from, reached, knownUntil, ts }) {
    const { power: before, window } = data;
    const power = typeof input === 'number' ? input : null;
    const known = before !== null && power !== null && ts <= knownUntil;
    // The trapezoid between the two measurements, or the part of it from a to b.
    const slope = known && ts > reached ? (power - before) / (ts - reached) : 0;
    const amount = (a: number, b: number) =>
      ((before! + slope * ((a + b) / 2 - reached)) * (b - a)) / 1000;
    advance(
      window,
      reached,
      ts,
      from,
      known && Number.isFinite(amount(reached, ts)) ? amount : null,
    );
    data.power = power;
    return (power === null) !== (before === null);
  },
  read({ power, window }, time) {
    const { from, reached, knownUntil, ts } = time;
    const { sum, knownMs } = total(window, from, reached);
    // It takes the next measurement to know the energy since the last one. Until
    // then, that time is only unknown when there can be no such measurement.
    const waiting = power !== null && ts <= knownUntil;
    return {
      value: Number.isFinite(sum) ? Number(sum.toPrecision(12)) + 0 : null,
      unknownMs: unknownTime(time, knownMs + (waiting ? ts - Math.max(reached, from) : 0)),
    };
  },
});
