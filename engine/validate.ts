import type { AnyDefinition, Format, InputType, Issue } from './kinds/kind.ts';
import type { DefinitionError, StateOutput } from './types.ts';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only the numbers of a signal can be used. */
const SIGNAL: InputType = { type: 'number' };

export function validate(format: Format, definitions: readonly unknown[]): DefinitionError[] {
  const ids = definitions.map((d) => (isObject(d) && typeof d.id === 'string' ? d.id : null));
  const known = new Set(ids);
  // Definitions that follow the schema. Only these can be checked further.
  const valid = new Map<string | null, AnyDefinition>();
  const issues = definitions.map((definition) => {
    const found = checkFormat(format, definition);
    if (found.length === 0) {
      const d = definition as AnyDefinition;
      if (!valid.has(d.id)) valid.set(d.id, d);
    }
    return found;
  });

  definitions.forEach((definition, index) => {
    const found = issues[index]!;
    const id = ids[index]!;
    if (id !== null && ids.indexOf(id) !== index) {
      found.push({ code: 'duplicate_id', path: '/id', message: `the id ${id} is already used` });
    }
    if (valid.get(id) !== definition) return;

    const d = definition as AnyDefinition;
    const kind = format.kinds.get(d.kind)!;
    const types = new Map(
      d.inputs.map((input) => [
        input.key,
        'computedId' in input ? outputType(valid.get(input.computedId)) : SIGNAL,
      ]),
    );
    found.push(...kind.check(d, types));
    d.inputs.forEach((input, i) => {
      if (d.inputs.findIndex((other) => other.key === input.key) !== i) {
        found.push({
          code: 'duplicate_key',
          path: `/inputs/${i}/key`,
          message: `the input key "${input.key}" is used more than once`,
        });
      }
      const type = 'computedId' in input ? valid.get(input.computedId)?.output.type : SIGNAL.type;
      if (type !== undefined && !kind.accepts.includes(type)) {
        found.push({
          code: 'input_type',
          path: `/inputs/${i}${'computedId' in input ? '/computedId' : ''}`,
          message: `"${d.kind}" cannot use an input of type "${type}"`,
        });
      }
      if (!('computedId' in input)) return;
      const path = `/inputs/${i}/computedId`;
      if (!known.has(input.computedId)) {
        found.push({
          code: 'unknown_reference',
          path,
          message: `there is no computed data point with the id ${input.computedId}`,
        });
      }
      if (dependsOn(valid, input.computedId, d.id)) {
        found.push({ code: 'cycle', path, message: 'the computed data point depends on itself' });
      }
    });
  });

  return issues.flatMap((found, index) =>
    found.map((issue) => ({ index, id: ids[index]!, ...issue })),
  );
}

function outputType(definition: AnyDefinition | undefined): InputType | undefined {
  if (!definition) return undefined;
  const { type, states } = definition.output as { type: InputType['type'] } & Partial<StateOutput>;
  return states ? { type, states: states.map((state) => state.key) } : { type };
}

function checkFormat(format: Format, definition: unknown): Issue[] {
  // A kind from a newer version gets its own code, so that it can be told apart
  // from a definition with errors.
  if (
    isObject(definition) &&
    typeof definition.kind === 'string' &&
    !format.kinds.has(definition.kind)
  ) {
    return [{ code: 'unknown_kind', path: '/kind', message: `unknown kind "${definition.kind}"` }];
  }
  return format.checkSchema(definition).map((error) => ({ code: 'schema', ...error }));
}

/** Whether `from` is `target`, or uses it directly or through others. */
function dependsOn(
  definitions: ReadonlyMap<string | null, AnyDefinition>,
  from: string,
  target: string,
): boolean {
  const seen = new Set([from]);
  for (const id of seen) {
    if (id === target) return true;
    for (const input of definitions.get(id)?.inputs ?? []) {
      if ('computedId' in input) seen.add(input.computedId);
    }
  }
  return false;
}
