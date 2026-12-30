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
  };
}

/** Grows into a union as kinds are added. */
export type ComputedDefinition = StatesDefinition;

export interface Measurement {
  path: string;
  source: string;
  /** Anything but a finite number, boolean or string counts as unknown. */
  value: unknown;
  /** RFC 3339 with a time zone. */
  ts: string;
}

/** null is unknown. */
export type Value = number | boolean | string | null;

export interface Change {
  id: string;
  value: Value;
  /** When the value changed, in UTC. */
  ts: string;
  previous: Value;
}

export interface CurrentValue {
  id: string;
  value: Value;
  /** When the value last changed, in UTC. null until the first change. */
  ts: string | null;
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
  | 'threshold_order';

export interface DefinitionError {
  /** Position in the list that was validated. */
  index: number;
  /** The id of the definition, or null when it has none. */
  id: string | null;
  code: ErrorCode;
  /** JSON Pointer within the definition, '' for the whole definition. */
  path: string;
  message: string;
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
}

/** Plain JSON. Treat it as opaque: store it and pass it back to createEngine. */
export interface EngineState {
  version: 1;
  computed: { [id: string]: SavedComputed };
}

export interface Engine {
  update(measurements: readonly Measurement[], now: string): Change[];
  current(): CurrentValue[];
  getState(): EngineState;
}
