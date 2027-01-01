// Types of the public API. The definition types mirror
// contracts/v1/computed.definition.schema.json.

export type Input =
  { key: string; path: string; source: string } | { key: string; computedId: string };

export interface StateOutput {
  type: 'state';
  /** Sorted from low to high. */
  states: { key: string; label: string }[];
}

export interface StatesDefinition {
  id: string;
  name: string;
  kind: 'states';
  inputs: Input[];
  output: StateOutput;
  params: {
    /** SI units, strictly increasing, one fewer than there are states. */
    thresholds: number[];
    /** SI units. */
    hysteresis: number;
    minDurationS: number;
    /** By the key of a state. Used instead of minDurationS for a change to it. */
    entryDelayS?: { [state: string]: number };
    /** As for `Delays`. */
    maxGapS?: number;
  };
}

export interface NumberOutput {
  type: 'number';
  /** For example "l" or "K". Empty for a number without a unit. */
  unit: string;
}

export interface BooleanOutput {
  type: 'boolean';
}

export type Condition = {
  /** The key of an input. */
  input: string;
  /** Reverses the result. */
  not?: boolean;
} & (
  | { op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq'; value: number }
  /** The key of a state, or true or false. */
  | { op: 'is'; value: string | boolean }
);

/** At least one of them is given. */
export interface Delays {
  /** Used in the directions that have no delay of their own. */
  minDurationS?: number;
  /** Delay to true. */
  onDelayS?: number;
  /** Delay to false. */
  offDelayS?: number;
  /**
   * How old the last measurement can be for a delay to be assumed to pass. No limit
   * when it is not given.
   */
  maxGapS?: number;
}

export interface LogicDefinition {
  id: string;
  name: string;
  kind: 'logic';
  inputs: Input[];
  output: BooleanOutput;
  params: {
    combine: 'all' | 'any';
    conditions: Condition[];
  } & Delays;
}

interface ArithmeticDefinition<K extends string> {
  id: string;
  name: string;
  kind: K;
  inputs: Input[];
  output: NumberOutput;
  params: Record<string, never>;
}

export type SumDefinition = ArithmeticDefinition<'sum'>;

/** The first input minus the second. */
export type DifferenceDefinition = ArithmeticDefinition<'difference'>;

export type ExpressionDefinition = {
  id: string;
  name: string;
  kind: 'expression';
  inputs: Input[];
} & (
  | { output: NumberOutput; params: { expression: string } }
  | { output: BooleanOutput; params: { expression: string } & Delays }
);

/** `today` starts at midnight in the time zone of the engine. */
export type Period = 'today' | 'last24h' | 'last7d';

interface TimedDefinition<K extends string, Unit extends string, Params> {
  id: string;
  name: string;
  kind: K;
  /** One input. */
  inputs: Input[];
  output: { type: 'number'; unit: Unit };
  params: Params & {
    /** The least time between changes that only come from time passing. 60 by default. */
    outputIntervalS?: number;
    /** How long a measurement is used when there is no newer one. 600 by default. */
    maxGapS?: number;
  };
}

/** The state to follow: a key when the input is a state, and otherwise true or false. */
type FollowedState =
  { stateKey: string; value?: undefined } | { stateKey?: undefined; value: boolean };

/** Seconds in a state. */
export type DurationDefinition = TimedDefinition<
  'duration',
  's',
  FollowedState & { period: Period }
>;

/** Seconds since the input was last in a state. */
export type TimeSinceDefinition = TimedDefinition<'time_since', 's', FollowedState>;

/** How many times a state was entered. */
export type CountDefinition = TimedDefinition<'count', '', FollowedState & { period: Period }>;

/** Joules from a power in watts. */
export type EnergyDefinition = TimedDefinition<'energy', 'J', { period: Period }>;

export type ComputedDefinition =
  | StatesDefinition
  | LogicDefinition
  | SumDefinition
  | DifferenceDefinition
  | ExpressionDefinition
  | DurationDefinition
  | TimeSinceDefinition
  | CountDefinition
  | EnergyDefinition;

export interface Measurement {
  path: string;
  source: string;
  /** Anything but a finite number counts as unknown. */
  value: unknown;
  /** RFC 3339 with a time zone. */
  ts: string;
}

/** null is unknown. */
export type Value = number | boolean | string | null;

/** What one condition of "logic" gave. */
export interface ConditionResult {
  /** Position in `params.conditions`, counted from 0. */
  condition: number;
  /** null when the value is unknown. */
  result: boolean | null;
  /** The value of the input that was used. */
  value: Value;
}

/** For the kinds that depend on time. */
export interface UnknownTime {
  /**
   * How much of the period the input was unknown, in seconds. For "time_since", of
   * the time since the input was last in the state.
   */
  unknownS: number;
}

/** A list for the kind "logic". */
export type Explanation = ConditionResult[] | UnknownTime;

export interface Change {
  id: string;
  value: Value;
  /** When the value changed, in UTC. */
  ts: string;
  /** The value before. The same as `value` when an assumed change is confirmed or taken back. */
  previous: Value;
  /**
   * The change is assumed from the last measurements. It is followed by another one
   * with the same `ts` when there are newer ones, or if it turns out to be different.
   */
  projected?: true;
  /** Why the value changed. Only for "logic" and the kinds that depend on time. */
  explanation?: Explanation;
}

export interface CurrentValue {
  id: string;
  value: Value;
  /** When the value last changed, in UTC. null until the first change. */
  ts: string | null;
  /** The value is assumed from the last measurements. */
  projected?: true;
  /**
   * For "logic", what the latest inputs give. For the kinds that depend on time, what
   * belongs to the value, once there has been a measurement.
   */
  explanation?: Explanation;
}

export type ErrorCode =
  | 'schema'
  | 'unknown_kind'
  | 'duplicate_id'
  | 'duplicate_key'
  | 'unknown_reference'
  | 'cycle'
  | 'input_type'
  | 'threshold_count'
  | 'threshold_order'
  | 'unknown_input'
  | 'condition_type'
  | 'unknown_state'
  | 'reserved_key'
  | 'expression_syntax'
  | 'unknown_name'
  | 'expression_type';

export interface DefinitionError {
  /** Position in the list that was validated. */
  index: number;
  /** The id of the definition, or null when it has none. */
  id: string | null;
  code: ErrorCode;
  /** JSON Pointer within the definition, '' for the whole definition. */
  path: string;
  message: string;
  /** Where in an expression the error is, counted from 1. */
  position?: number;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One computed data point in a saved state. Times are milliseconds since 1970. */
export interface SavedComputed {
  /** Everything in the definition that affects the result. */
  signature: string;
  value: Value;
  changedAt: number | null;
  /** The latest measurement time that has been handled. */
  clock: number | null;
  inputs: { [key: string]: { value: Value; ts: number } };
  /** Belongs to the kind, for example a pending change. */
  memory: Json;
  /** The assumed changes that were given and can still be corrected, in order. */
  projected?: [ts: number, value: Value][];
}

export interface Horizon {
  /** For the values that depend on time. */
  timed: number;
  /** For delays: the latest `now` with an empty list. null when there was none. */
  delays: number | null;
}

/** Plain JSON. Treat it as opaque: store it and pass it back to createEngine. */
export interface EngineState {
  version: 1;
  /** The time that values are assumed until. */
  horizon?: Horizon;
  computed: { [id: string]: SavedComputed };
}

export interface EngineOptions {
  /** IANA name of the time zone of the boat, for example "Europe/Oslo". "UTC" by default. */
  timeZone?: string;
}

export interface Engine {
  /** An empty list gives what can be assumed until `now`. */
  update(measurements: readonly Measurement[], now: string): Change[];
  current(): CurrentValue[];
  getState(): EngineState;
}
