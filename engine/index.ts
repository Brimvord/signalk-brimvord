import { create } from './engine.ts';
import { difference, sum } from './kinds/arithmetic.ts';
import { expression } from './kinds/expression.ts';
import type { Format, Kind } from './kinds/kind.ts';
import { logic } from './kinds/logic.ts';
import { states } from './kinds/states.ts';
import { computedDefinition } from './schema.js';
import type { ComputedDefinition, DefinitionError, Engine, EngineState } from './types.ts';
import { validate } from './validate.ts';

const V1: Format = {
  checkSchema: (definition) =>
    computedDefinition(definition)
      ? []
      : (computedDefinition.errors ?? [])
          // Only says that a condition failed, next to the error that made it fail.
          .filter(({ keyword }) => keyword !== 'if')
          .map(({ instancePath, message = 'is invalid' }) => ({ path: instancePath, message })),
  kinds: new Map(
    Object.entries({ states, logic, sum, difference, expression }) as unknown as [string, Kind][],
  ),
};

/** Returns every error in the definitions, or an empty list when they can be used. */
export const validateDefinitions = (definitions: readonly unknown[]): DefinitionError[] =>
  validate(V1, definitions);

/**
 * Creates an engine, and continues from `savedState` for the definitions that are
 * the same as when it was saved. Throws InvalidDefinitionsError when
 * validateDefinitions finds errors.
 */
export const createEngine = (
  definitions: readonly ComputedDefinition[],
  savedState?: EngineState | null,
): Engine => create(V1, definitions, savedState);

export { InvalidDefinitionsError } from './engine.ts';
export type * from './types.ts';
