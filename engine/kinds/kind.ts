import type { ErrorCode, Input, Json, Value } from '../types.ts';

/** What every definition has, whatever its kind. */
export interface AnyDefinition {
  id: string;
  name: string;
  kind: string;
  inputs: Input[];
  output: { type: string };
  params: object;
}

export interface Issue {
  code: ErrorCode;
  path: string;
  message: string;
}

export interface Step {
  /** Every change of the value, in order of time and never later than the step. */
  changes: { value: Value; ts: number }[];
  memory: Json;
}

/** How one kind of computed data point is checked and calculated. */
export interface Kind<D extends AnyDefinition = AnyDefinition> {
  /** Output types that another computed data point can have to be used as input. */
  accepts: readonly string[];
  /** Checks that JSON Schema cannot express. The definition follows the schema. */
  check(definition: D): Issue[];
  /** What affects the result besides kind and inputs. A change of it resets the state. */
  signature(definition: D): unknown;
  /** Called at each time an input was measured, with the latest value of every input. */
  step(
    definition: D,
    previous: { value: Value; memory: Json },
    inputs: { readonly [key: string]: Value },
    ts: number,
  ): Step;
}

/** A version of the definition format: its schema and the kinds it has. */
export interface Format {
  checkSchema(definition: unknown): { path: string; message: string }[];
  kinds: ReadonlyMap<string, Kind>;
}
