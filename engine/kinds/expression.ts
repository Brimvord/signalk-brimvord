import { compile, type Evaluate, ExpressionError, RESERVED } from '../expression.ts';
import type { Delays, ExpressionDefinition } from '../types.ts';
import type { Issue, Kind } from './kind.ts';
import { delayTo, hold, setNumber } from './steps.ts';

/** Parsed expressions, for as long as the engine that uses the definition. */
const compiled = new WeakMap<ExpressionDefinition, Evaluate>();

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

  signature: ({ output, params }) => [output.type, params],

  step(definition, previous, inputs, ts) {
    let evaluate = compiled.get(definition);
    if (!evaluate) {
      // The types were checked when the definition was validated.
      const untyped = new Map(definition.inputs.map(({ key }) => [key, undefined]));
      evaluate = compile(definition.params.expression, untyped, definition.output.type);
      compiled.set(definition, evaluate);
    }
    const value = evaluate(inputs);
    return definition.output.type === 'boolean'
      ? hold(previous, delayTo(definition.params as Delays), ts, () => value as boolean | null)
      : setNumber(previous, value as number | null, ts);
  },
};
