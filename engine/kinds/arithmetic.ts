import type { DifferenceDefinition, SumDefinition, Value } from '../types.ts';
import type { AnyDefinition, Kind } from './kind.ts';
import { setNumber } from './steps.ts';

/** A number calculated from all inputs in order, and unknown if one of them is. */
const arithmetic = <D extends AnyDefinition>(
  calculate: (a: number, b: number) => number,
): Kind<D> => ({
  accepts: ['number'],
  check: () => [],
  signature: () => null,
  step({ inputs: list }, previous, inputs, ts) {
    const values = list.map(({ key }) => inputs[key]!);
    return setNumber(previous, values.every(isNumber) ? values.reduce(calculate) : null, ts);
  },
});

const isNumber = (value: Value): value is number => typeof value === 'number';

export const sum = arithmetic<SumDefinition>((a, b) => a + b);
export const difference = arithmetic<DifferenceDefinition>((a, b) => a - b);
