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

export interface LogicDefinition {
  id: string;
  name: string;
  kind: 'logic';
  inputs: Input[];
  output: BooleanOutput;
  params: {
    combine: 'all' | 'any';
    conditions: Condition[];
    minDurationS: number;
  };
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
  | { output: BooleanOutput; params: { expression: string; minDurationS: number } }
);

export type ComputedDefinition =
  StatesDefinition | LogicDefinition | SumDefinition | DifferenceDefinition | ExpressionDefinition;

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

export interface Change {
  id: string;
  value: Value;
  /** When the value changed, in UTC. */
  ts: string;
  previous: Value;
  /** Why the value changed. Only for the kind "logic". */
  explanation?: ConditionResult[];
}

export interface CurrentValue {
  id: string;
  value: Value;
  /** When the value last changed, in UTC. null until the first change. */
  ts: string | null;
  /** What the latest inputs give. Only for the kind "logic". */
  explanation?: ConditionResult[];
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
