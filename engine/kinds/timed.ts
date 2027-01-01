// The kinds that depend on time: duration, time_since, count and energy.
//
// A measurement tells what happened until then, and that is added to the saved
// state. When time passes without one, the value is calculated as if nothing has
// changed since, but nothing is added. Measurements that were delayed are therefore
// still counted at the time they were made.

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

type TimedDefinition = AnyDefinition & { params: { period?: Period; outputIntervalS?: number } };

interface Reading {
  value: number | null;
  unknownMs: number;
}

interface Memory<Data> {
  data: Data;
  /** The input has been handled until here. */
  reached: number;
  /** When the value was last calculated. null until the first time. */
  outputAt: number | null;
  /** The input has changed state, so the value is to be calculated without waiting. */
  due: boolean;
  /** The unknown time that belongs to the value. */
  unknownMs: number;
}

/** What is different between the kinds. `from` is the start of the period. */
interface Meter<D extends TimedDefinition, Data> {
  accepts: Kind['accepts'];
  check?: Kind<D>['check'];
  signature(definition: D): unknown;
  create(ts: number): Data;
  /** Handles the input at `ts`, and returns whether it changed state. */
  measure(
    definition: D,
    data: Data,
    input: Value,
    time: { reached: number; ts: number; from: number },
  ): boolean;
  /** The value at `ts`, when nothing has changed since `reached`. */
  read(definition: D, data: Data, time: { reached: number; ts: number; from: number }): Reading;
}

function timed<D extends TimedDefinition, Data>(meter: Meter<D, Data>): Kind<D> {
  /** Calculates the value at `ts` if it is time to. */
  function output(
    definition: D,
    memory: Memory<Data>,
    current: Value,
    ts: number,
    calendar: Calendar,
  ): Step {
    const { period, outputIntervalS = DEFAULT_OUTPUT_INTERVAL_S } = definition.params;
    const changes: Step['changes'] = [];
    const set = (value: number | null, unknownMs: number, at: number) => {
      memory.outputAt = at;
      memory.unknownMs = unknownMs;
      if (value !== current) changes.push({ value, ts: at, explanation: explain(memory) });
      current = value;
    };

    if (period === 'today' && memory.outputAt !== null) {
      const midnight = calendar.day(memory.outputAt).end;
      if (midnight <= ts) set(0, 0, midnight);
    }
    if (
      memory.due ||
      memory.outputAt === null ||
      ts - memory.outputAt >= Math.round(outputIntervalS * 1000)
    ) {
      const from = periodStart(period, ts, calendar);
      const { value, unknownMs } = meter.read(definition, memory.data, {
        reached: memory.reached,
        ts,
        from,
      });
      set(value, unknownMs, ts);
      memory.due = false;
    }
    return { changes, memory: memory as unknown as Json };
  }

  return {
    accepts: meter.accepts,
    check: meter.check ?? (() => []),
    // Another interval only affects when the value is calculated.
    signature: meter.signature,

    step(definition, previous, inputs, ts, calendar) {
      const memory = (previous.memory as unknown as Memory<Data> | null) ?? {
        data: meter.create(ts),
        reached: ts,
        outputAt: null,
        due: false,
        unknownMs: 0,
      };
      const { reached } = memory;
      const from = periodStart(definition.params.period, ts, calendar);
      const input = inputs[definition.inputs[0]!.key]!;
      if (meter.measure(definition, memory.data, input, { reached, ts, from })) memory.due = true;
      memory.reached = ts;
      // A later value has been given already. The next one will be right.
      if (memory.outputAt !== null && ts < memory.outputAt) {
        return { changes: [], memory: memory as unknown as Json };
      }
      return output(definition, memory, previous.value, ts, calendar);
    },

    tick(definition, previous, ts, calendar) {
      const memory = previous.memory as unknown as Memory<Data> | null;
      if (!memory) return { changes: [], memory: null }; // nothing was measured yet
      const at = Math.max(ts, memory.reached, memory.outputAt ?? ts);
      return output(definition, memory, previous.value, at, calendar);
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

/** The known time in the period, with the time since the last measurement. */
const sinceReached = ({ on }: StateData, reached: number, ts: number, from: number) =>
  on === null ? 0 : ts - Math.max(reached, from);

const unknownTime = (from: number, ts: number, knownMs: number) =>
  Math.max(0, Math.round(ts - from - knownMs));

export const duration = timed<DurationDefinition, StateData>({
  ...followsState,
  create: createStateData,
  measure(definition, data, input, { reached, ts, from }) {
    const { on, window } = data;
    const amount = (a: number, b: number) => (on ? b - a : 0);
    advance(window, reached, ts, from, on === null ? null : amount);
    data.on = isOn(definition, input);
    return data.on !== on;
  },
  read(_definition, data, { reached, ts, from }) {
    const { sum, knownMs } = total(data.window, from, reached);
    const since = sinceReached(data, reached, ts, from);
    return {
      value: Math.round(sum + (data.on ? since : 0)) / 1000,
      unknownMs: unknownTime(from, ts, knownMs + since),
    };
  },
});

export const count = timed<CountDefinition, StateData & { lastKnown: boolean | null }>({
  ...followsState,
  create: (ts) => ({ ...createStateData(ts), lastKnown: null }),
  measure(definition, data, input, { reached, ts, from }) {
    const { on, window } = data;
    advance(window, reached, ts, from, on === null ? null : () => 0);
    data.on = isOn(definition, input);
    // The state was entered only if the input is known to have been in another.
    if (data.on && data.lastKnown === false) window.open.sum++;
    data.lastKnown = data.on ?? data.lastKnown;
    return data.on !== on;
  },
  read(_definition, data, { reached, ts, from }) {
    const { sum, knownMs } = total(data.window, from, reached, true);
    const since = sinceReached(data, reached, ts, from);
    return { value: sum, unknownMs: unknownTime(from, ts, knownMs + since) };
  },
});

interface TimeSinceData {
  on: boolean | null;
  /** When the input was last in the state. null until the first time. */
  seenAt: number | null;
  /** The unknown time since then. */
  unknownMs: number;
}

export const timeSince = timed<TimeSinceDefinition, TimeSinceData>({
  ...followsState,
  create: () => ({ on: null, seenAt: null, unknownMs: 0 }),
  measure(definition, data, input, { reached, ts }) {
    const { on } = data;
    data.on = isOn(definition, input);
    if (on || data.on) {
      data.seenAt = ts;
      data.unknownMs = 0;
    } else if (on === null) data.unknownMs += ts - reached;
    return data.on !== on;
  },
  read(_definition, { on, seenAt, unknownMs }, { reached, ts }) {
    return {
      value: on ? 0 : seenAt === null ? null : (ts - seenAt) / 1000,
      unknownMs: unknownMs + (on === null ? ts - reached : 0),
    };
  },
});

interface EnergyData {
  power: number | null;
  window: Window;
}

const maxGapMs = ({ params: { maxGapS = DEFAULT_MAX_GAP_S } }: EnergyDefinition) =>
  Math.round(maxGapS * 1000);

export const energy = timed<EnergyDefinition, EnergyData>({
  accepts: ['number'],
  signature: (definition) => [definition.params.period, maxGapMs(definition)],
  create: (ts) => ({ power: null, window: createWindow(ts) }),
  measure(definition, data, input, { reached, ts, from }) {
    const { power: before, window } = data;
    const power = typeof input === 'number' ? input : null;
    const known = before !== null && power !== null && ts - reached <= maxGapMs(definition);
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
  read(definition, { power, window }, { reached, ts, from }) {
    const { sum, knownMs } = total(window, from, reached);
    // It takes the next measurement to know the energy since the last one. Until
    // then, that time is only unknown when there can be no such measurement.
    const waiting = power !== null && ts - reached <= maxGapMs(definition);
    return {
      value: Number.isFinite(sum) ? Number(sum.toPrecision(12)) + 0 : null,
      unknownMs: unknownTime(from, ts, knownMs + (waiting ? ts - Math.max(reached, from) : 0)),
    };
  },
});
