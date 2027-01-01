import { compile, type Evaluate, ExpressionError, RESERVED } from '../expression.ts';
import type { Delays, ExpressionDefinition, Value } from '../types.ts';
import type { Inputs, Issue, Kind } from './kind.ts';
import { delayTo, held, setNumber } from './steps.ts';

/** Parsed expressions, for as long as the engine that uses the definition. */
const compiled = new WeakMap<ExpressionDefinition, Evaluate>();

type Definition = ExpressionDefinition & { params: Delays };

function calculate(definition: ExpressionDefinition, inputs: Inputs): Value {
  let evaluate = compiled.get(definition);
  if (!evaluate) {
    // The types were checked when the definition was validated.
    const untyped = new Map(definition.inputs.map(({ key }) => [key, undefined]));
    evaluate = compile(definition.params.expression, untyped, definition.output.type);
    compiled.set(definition, evaluate);
  }
  return evaluate(inputs);
}

/** For a result that is true or false. */
const hold = held<ExpressionDefinition>(
  ({ params }) => delayTo(params as Delays),
  (definition, _current, inputs) => calculate(definition, inputs) as boolean | null,
);

export const expression: Kind<ExpressionDefinition> = {
  accepts: ['number', 'boolean', 'state'],

  check({ inputs, output, params }, types) {
    const issues: Issue[] = [];
    inputs.forEach(({ key }, i) => {
      if (RESERVED.has(key)) {
        issues.push({
          code: 'reserved_key',
          path: `/inputs/${i}/key`,
          message: `"${key}" is a word in the expression language, and cannot be the key of an input`,
        });
      }
    });
    try {
      compile(params.expression, types, output.type);
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      const { code, message, position } = error;
      issues.push({ code, path: '/params/expression', message, position });
    }
    return issues;
  },

  // maxGapS only affects what is projected from the state.
  signature: ({ output, params: { maxGapS: _, ...params } }: Definition) => [output.type, params],

  ...hold,

  step: (definition, previous, inputs, ts, context) =>
    definition.output.type === 'boolean'
      ? hold.step(definition, previous, inputs, ts, context)
      : setNumber(previous, calculate(definition, inputs) as number | null, ts),
};
