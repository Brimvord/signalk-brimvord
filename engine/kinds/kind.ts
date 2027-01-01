import type { Calendar } from '../time-zone.ts';
import type { ErrorCode, Explanation, Input, Json, Value } from '../types.ts';

/** What every definition has, whatever its kind. */
export interface AnyDefinition {
  id: string;
  name: string;
  kind: string;
  inputs: Input[];
  output: { type: string };
  params: object;
}

/** The type of an input: that of the computed data point, or a number for a signal. */
export interface InputType {
  type: 'number' | 'boolean' | 'state';
  /** The keys of the states, when the type is "state". */
  states?: readonly string[];
}

export interface Issue {
  code: ErrorCode;
  path: string;
  message: string;
  /** Where in an expression, counted from 1. */
  position?: number;
}

export interface Step {
  /**
   * Every change of the value, in order of time and never later than the step.
   * `held` says that a minimum duration passed, so that the change comes from the
   * inputs before this step. `explanation` is used instead of `explain`.
   */
  changes: { value: Value; ts: number; held?: boolean; explanation?: Explanation }[];
  memory: Json;
}

/** How one kind of computed data point is checked and calculated. */
export interface Kind<D extends AnyDefinition = AnyDefinition> {
  /** The types that an input can have. A signal is a number. */
  accepts: readonly string[];
  /**
   * Checks that JSON Schema cannot express. The definition follows the schema.
   * `types` has every input, with undefined for those that have an error of their own.
   */
  check(definition: D, types: ReadonlyMap<string, InputType | undefined>): Issue[];
  /** What affects the result besides kind and inputs. A change of it resets the state. */
  signature(definition: D): unknown;
  /** Called at each time an input was measured, with the latest value of every input. */
  step(
    definition: D,
    previous: { value: Value; memory: Json },
    inputs: { readonly [key: string]: Value },
    ts: number,
    calendar: Calendar,
  ): Step;
  /**
   * For kinds where the value depends on time: called when it is `ts` and the inputs
   * are the same. The step can be later than `ts`, if the last one was.
   */
  tick?(
    definition: D,
    previous: { value: Value; memory: Json },
    ts: number,
    calendar: Calendar,
  ): Step;
  /** Why the value is what it is, for kinds that can tell. */
  explain?(
    definition: D,
    inputs: { readonly [key: string]: Value },
    memory: Json,
  ): Explanation | undefined;
}

/** A version of the definition format: its schema and the kinds it has. */
export interface Format {
  checkSchema(definition: unknown): { path: string; message: string }[];
  kinds: ReadonlyMap<string, Kind>;
}
