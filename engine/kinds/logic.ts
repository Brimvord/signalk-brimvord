import type { Condition, ConditionResult, LogicDefinition } from '../types.ts';
import type { Inputs, InputType, Issue, Kind } from './kind.ts';
import { all, any, compare, not } from './operators.ts';
import { delayTo, held } from './steps.ts';

export const logic: Kind<LogicDefinition> = {
  accepts: ['number', 'boolean', 'state'],

  check({ params: { conditions } }, types) {
    return conditions.flatMap((condition, i) => {
      const issue = checkCondition(condition, types);
      if (!issue) return [];
      const { code, path, message } = issue;
      return [
        {
          code,
          path: `/params/conditions/${i}${path}`,
          message: `condition ${i + 1}: ${message}`,
        },
      ];
    });
  },

  // maxGapS only affects what is projected from the state.
  signature: ({ params: { maxGapS: _, ...params } }) => params,

  ...held<LogicDefinition>(
    ({ params }) => delayTo(params),
    ({ params }, _current, inputs) => {
      const results = params.conditions.map((condition) => evaluate(condition, inputs));
      return params.combine === 'all' ? all(results) : any(results);
    },
  ),

  explain: ({ params }, inputs) =>
    params.conditions.map((condition, i): ConditionResult => ({
      condition: i,
      result: evaluate(condition, inputs),
      value: inputs[condition.input]!,
    })),
};

function evaluate(condition: Condition, inputs: Inputs): boolean | null {
  const value = inputs[condition.input]!;
  if (value === null) return null;
  // The definition is checked, so both sides have the type that the operator needs.
  const result =
    condition.op === 'is'
      ? value === condition.value
      : compare[condition.op](value as number, condition.value);
  return condition.not ? not(result) : result;
}

function checkCondition(
  { input, op, value }: Condition,
  types: ReadonlyMap<string, InputType | undefined>,
): Issue | null {
  if (!types.has(input)) {
    return {
      code: 'unknown_input',
      path: '/input',
      message: `there is no input with the key "${input}"`,
    };
  }
  const type = types.get(input);
  if (!type) return null; // the input has an error of its own

  const mismatch = (path: string, message: string): Issue => ({
    code: 'condition_type',
    path,
    message,
  });
  if (type.type === 'number') {
    return op === 'is'
      ? mismatch('/op', `"${input}" is a number, so op must be gt, gte, lt, lte, eq or neq`)
      : null;
  }
  const name = type.type === 'state' ? 'a state' : 'true or false';
  if (op !== 'is') return mismatch('/op', `"${input}" is ${name}, so op must be "is"`);
  if (type.type === 'boolean') {
    return typeof value === 'boolean'
      ? null
      : mismatch('/value', `"${input}" is ${name}, so value must be true or false`);
  }
  if (typeof value !== 'string') {
    return mismatch('/value', `"${input}" is ${name}, so value must be the key of a state`);
  }
  return type.states!.includes(value)
    ? null
    : {
        code: 'unknown_state',
        path: '/value',
        message: `"${input}" has no state "${value}", only ${type.states!.join(', ')}`,
      };
}
