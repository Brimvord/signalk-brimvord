// What the kinds "logic" and "expression" have in common. null is unknown.

type Ternary = boolean | null;

export const compare = {
  gt: (a: number, b: number) => a > b,
  gte: (a: number, b: number) => a >= b,
  lt: (a: number, b: number) => a < b,
  lte: (a: number, b: number) => a <= b,
  eq: (a: unknown, b: unknown) => a === b,
  neq: (a: unknown, b: unknown) => a !== b,
};

export const not = (value: Ternary): Ternary => (value === null ? null : !value);

export const all = (values: readonly Ternary[]): Ternary =>
  values.includes(false) ? false : values.includes(null) ? null : true;

export const any = (values: readonly Ternary[]): Ternary =>
  values.includes(true) ? true : values.includes(null) ? null : false;
