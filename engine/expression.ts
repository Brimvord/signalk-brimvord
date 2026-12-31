// The expression language: a parser that checks types on the way, and builds a
// function from closures. The text is never run as code. The grammar is in the
// README.

import type { InputType } from './kinds/kind.ts';
import { all, any, compare, not } from './kinds/operators.ts';
import type { ErrorCode, Value } from './types.ts';

const MAX_DEPTH = 32;
const MAX_DECIMALS = 10;

/** Words that cannot be used as the key of an input. */
export const RESERVED: ReadonlySet<string> = new Set(['and', 'or', 'not', 'true', 'false']);

export type Evaluate = (inputs: { readonly [key: string]: Value }) => Value;

export class ExpressionError extends Error {
  readonly code: ErrorCode;
  /** Counted from 1. */
  readonly position: number;

  constructor(code: ErrorCode, message: string, position: number) {
    super(`${message} at character ${position}`);
    this.code = code;
    this.position = position;
  }
}

interface Token {
  kind: 'number' | 'name' | 'text' | 'symbol' | 'end';
  text: string;
  position: number;
}

/** A part of the expression. */
interface Part {
  /** "text" is a state key in quotes. undefined for an input that has an error of its own. */
  type: 'number' | 'boolean' | 'state' | 'text' | undefined;
  position: number;
  evaluate: Evaluate;
  /** The value of a number or a text that is written in the expression. */
  literal?: number | string;
  /** The keys of the states, and the name of the input that has them. */
  states?: { input: string; keys: readonly string[] };
}

const TYPE_NAMES = {
  number: 'a number',
  boolean: 'true or false',
  state: 'a state',
  text: 'a text in quotes',
};

const COMPARISONS = new Map<string, keyof typeof compare>([
  ['<', 'lt'],
  ['<=', 'lte'],
  ['>', 'gt'],
  ['>=', 'gte'],
  ['==', 'eq'],
  ['!=', 'neq'],
]);

// Division by zero gives Infinity or NaN, which calculate() makes unknown.
const ARITHMETIC = new Map<string, (a: number, b: number) => number>([
  ['+', (a, b) => a + b],
  ['-', (a, b) => a - b],
  ['*', (a, b) => a * b],
  ['/', (a, b) => a / b],
  ['%', (a, b) => a % b],
]);

/** The functions that take and give numbers. "if" is on its own. */
const FUNCTIONS = new Map<string, { min: number; max: number; run: (...n: number[]) => number }>([
  ['abs', { min: 1, max: 1, run: Math.abs }],
  ['min', { min: 2, max: Infinity, run: Math.min }],
  ['max', { min: 2, max: Infinity, run: Math.max }],
  ['round', { min: 2, max: 2, run: (x, decimals) => round(x!, decimals!) }],
  ['clamp', { min: 3, max: 3, run: (x, low, high) => Math.min(Math.max(x!, low!), high!) }],
]);

/**
 * Parses an expression and checks its types. Throws ExpressionError for the first
 * error. `types` has every input, with undefined for a type that is not known.
 */
export function compile(
  text: string,
  types: ReadonlyMap<string, InputType | undefined>,
  output: 'number' | 'boolean',
): Evaluate {
  const next = tokenizer(text);
  let token = next();
  let depth = 0;

  /** The current token, after moving on to the next one. */
  function take(): Token {
    const taken = token;
    token = next();
    return taken;
  }

  const at = (...symbols: string[]) => token.kind === 'symbol' && symbols.includes(token.text);
  const atWord = (word: string) => token.kind === 'name' && token.text === word;

  function expect(symbol: string): void {
    if (!at(symbol)) fail('expression_syntax', `expected "${symbol}"${instead(token)}`, token);
    take();
  }

  function nested<T>(from: Token, parse: () => T): T {
    if (++depth > MAX_DEPTH) {
      fail('expression_syntax', `more than ${MAX_DEPTH} levels`, from);
    }
    const result = parse();
    depth--;
    return result;
  }

  function parseOr(): Part {
    return parseLogic('or', any, () => parseLogic('and', all, parseNot));
  }

  function parseLogic(word: string, combine: typeof all, operand: () => Part): Part {
    const first = operand();
    if (!atWord(word)) return first;
    const parts = [first];
    while (atWord(word)) {
      take();
      parts.push(operand());
    }
    for (const part of parts) need('boolean', part, word);
    return {
      type: 'boolean',
      position: first.position,
      evaluate: (inputs) => combine(parts.map((part) => part.evaluate(inputs) as boolean | null)),
    };
  }

  function parseNot(): Part {
    if (!atWord('not')) return parseComparison();
    const operator = take();
    const operand = need('boolean', nested(operator, parseNot), 'not');
    return {
      type: 'boolean',
      position: operator.position,
      evaluate: (inputs) => not(operand.evaluate(inputs) as boolean | null),
    };
  }

  function parseComparison(): Part {
    const left = parseSum();
    if (!at(...COMPARISONS.keys())) return left;
    const operator = take();
    const right = parseSum();
    if (at(...COMPARISONS.keys())) {
      fail('expression_syntax', 'comparisons cannot be chained, use "and"', token);
    }
    if (operator.text === '==' || operator.text === '!=') checkEquality(left, right, operator);
    else for (const part of [left, right]) need('number', part, operator.text);
    return {
      type: 'boolean',
      position: left.position,
      evaluate: known([left, right], compare[COMPARISONS.get(operator.text)!]),
    };
  }

  const parseSum = () => parseArithmetic(['+', '-'], parseProduct);
  const parseProduct = () => parseArithmetic(['*', '/', '%'], parseSign);

  function parseArithmetic(symbols: string[], operand: () => Part): Part {
    let left = operand();
    while (at(...symbols)) {
      const { text: symbol } = take();
      const parts = [left, operand()];
      for (const part of parts) need('number', part, symbol);
      left = {
        type: 'number',
        position: left.position,
        evaluate: calculate(parts, ARITHMETIC.get(symbol)!),
      };
    }
    return left;
  }

  function parseSign(): Part {
    if (!at('+', '-')) return parseValue();
    const sign = take();
    const operand = need('number', nested(sign, parseSign), sign.text);
    const factor = sign.text === '-' ? -1 : 1;
    return {
      type: 'number',
      position: sign.position,
      evaluate: calculate([operand], (value) => factor * value),
      ...(typeof operand.literal === 'number' && { literal: factor * operand.literal }),
    };
  }

  function parseValue(): Part {
    const start = take();
    const { kind, text, position } = start;
    if (kind === 'number') {
      const value = Number(text);
      if (!Number.isFinite(value)) fail('expression_syntax', 'too large number', start);
      return { type: 'number', position, evaluate: () => value, literal: value };
    }
    if (kind === 'text') {
      const value = text.slice(1, -1);
      return { type: 'text', position, evaluate: () => value, literal: value };
    }
    if (kind === 'symbol' && text === '(') {
      return nested(start, () => {
        const inner = parseOr();
        expect(')');
        return { ...inner, position };
      });
    }
    if (kind !== 'name' || (RESERVED.has(text) && text !== 'true' && text !== 'false')) {
      return fail(
        'expression_syntax',
        kind === 'end' ? 'the expression ends too early' : `unexpected ${quote(start)}`,
        start,
      );
    }
    if (text === 'true' || text === 'false') {
      return { type: 'boolean', position, evaluate: () => text === 'true' };
    }
    if (at('(')) return nested(start, () => parseCall(start));
    if (!types.has(text)) return fail('unknown_name', `unknown name "${text}"`, start);
    const input = types.get(text);
    return {
      type: input?.type,
      position,
      evaluate: (inputs) => inputs[text]!,
      ...(input?.states && { states: { input: text, keys: input.states } }),
    };
  }

  function parseCall(name: Token): Part {
    const { text, position } = name;
    const numeric = FUNCTIONS.get(text);
    if (!numeric && text !== 'if') fail('unknown_name', `unknown function "${text}"`, name);
    const { min, max } = numeric ?? { min: 3, max: 3 };

    expect('(');
    const args: Part[] = [];
    if (!at(')')) {
      args.push(parseOr());
      while (at(',')) {
        take();
        args.push(parseOr());
      }
    }
    expect(')');
    if (args.length < min || args.length > max) {
      const count = max === min ? `${min}` : `at least ${min}`;
      const values = min === 1 ? 'value' : 'values';
      fail('expression_syntax', `"${text}" needs ${count} ${values}, not ${args.length}`, name);
    }

    if (!numeric) return choose(position, args as [Part, Part, Part]);
    for (const arg of args) need('number', arg, text);
    if (text === 'round') {
      const { literal, position: from } = args[1]!;
      if (!Number.isInteger(literal) || Math.abs(literal as number) > MAX_DECIMALS) {
        const range = `from -${MAX_DECIMALS} to ${MAX_DECIMALS}`;
        fail('expression_type', `the decimals of "round" must be a whole number ${range}`, {
          position: from,
        });
      }
    }
    return { type: 'number', position, evaluate: calculate(args, numeric.run) };
  }

  const result = parseOr();
  if (token.kind !== 'end') fail('expression_syntax', `unexpected ${quote(token)}`, token);
  noState(result);
  if (result.type !== undefined && result.type !== output) {
    const { [output]: wanted, [result.type]: actual } = TYPE_NAMES;
    fail('expression_type', `the result must be ${wanted}, not ${actual},`, result);
  }
  return result.evaluate;
}

/** if(condition, a, b). An unknown value that is not chosen does not matter. */
function choose(position: number, [condition, a, b]: [Part, Part, Part]): Part {
  need('boolean', condition, 'if');
  noState(a);
  noState(b);
  if (a.type && b.type && a.type !== b.type) {
    fail('expression_type', 'both results of "if" must have the same type', b);
  }
  return {
    type: a.type ?? b.type,
    position,
    evaluate: (inputs) => {
      const chosen = condition.evaluate(inputs);
      return chosen === null ? null : (chosen ? a : b).evaluate(inputs);
    },
  };
}

function checkEquality(left: Part, right: Part, operator: Token): void {
  const [text, other] = left.type === 'text' ? [left, right] : [right, left];
  if (text.type !== 'text') {
    noState(left);
    noState(right);
    if (left.type && right.type && left.type !== right.type) {
      const [a, b] = [TYPE_NAMES[left.type], TYPE_NAMES[right.type]];
      fail('expression_type', `cannot compare ${a} with ${b}`, operator);
    }
    return;
  }
  if (other.type !== undefined && other.type !== 'state') {
    fail('expression_type', 'a text in quotes can only be compared with a state', text);
  }
  if (other.states && !other.states.keys.includes(text.literal as string)) {
    const { input, keys } = other.states;
    fail(
      'unknown_state',
      `"${input}" has no state "${text.literal}", only ${keys.join(', ')},`,
      text,
    );
  }
}

/** A state and its key in quotes can only be used with == and !=. */
function noState(part: Part): void {
  if (part.type === 'state' || part.type === 'text') {
    fail('expression_type', 'a state can only be compared with a state key in quotes', part);
  }
}

function need(type: 'number' | 'boolean', part: Part, user: string): Part {
  if (part.type !== undefined && part.type !== type) {
    fail(
      'expression_type',
      `"${user}" needs ${TYPE_NAMES[type]}, not ${TYPE_NAMES[part.type]},`,
      part,
    );
  }
  return part;
}

/** Runs `run` with the values of the parts, or gives unknown if one of them is. */
function known(parts: readonly Part[], run: (...values: never[]) => Value): Evaluate {
  return (inputs) => {
    const values: Value[] = [];
    for (const part of parts) {
      const value = part.evaluate(inputs);
      if (value === null) return null;
      values.push(value);
    }
    return run(...(values as never[]));
  };
}

/** The same for numbers, where a result that is not finite is unknown. */
const calculate = (parts: readonly Part[], run: (...values: number[]) => number): Evaluate =>
  known(parts, (...values: number[]) => {
    const result = run(...values);
    return Number.isFinite(result) ? result : null;
  });

/** Rounds the number as it is written, half away from zero: 1.005 becomes 1.01. */
function round(value: number, decimals: number): number {
  const shift = (x: number, by: number) => {
    const [digits, exponent = '0'] = String(x).split('e');
    return Number(`${digits}e${Number(exponent) + by}`);
  };
  return Math.sign(value) * shift(Math.round(shift(Math.abs(value), decimals)), -decimals);
}

function tokenizer(text: string): () => Token {
  const pattern =
    /(?<number>[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|(?<name>[A-Za-z_][A-Za-z0-9_]*)|(?<text>"[^"]*")|(?<symbol>[<>=!]=|[-+*/%()<>,])/y;
  let index = 0;
  return () => {
    while (/\s/.test(text.charAt(index))) index++;
    const position = index + 1;
    if (index === text.length) return { kind: 'end', text: '', position };
    pattern.lastIndex = index;
    const groups = pattern.exec(text)?.groups;
    if (!groups) {
      const character = String.fromCodePoint(text.codePointAt(index)!);
      const message =
        character === '"'
          ? 'missing the closing quote of the text that starts'
          : character === '='
            ? 'use "==" to compare,'
            : `unexpected "${character}"`;
      return fail('expression_syntax', message, { position });
    }
    const [kind, value] = Object.entries(groups).find(([, group]) => group !== undefined)!;
    index += value.length;
    return { kind: kind as Token['kind'], text: value, position };
  };
}

const quote = ({ kind, text }: Token) => (kind === 'text' ? text : `"${text}"`);
const instead = (token: Token) => (token.kind === 'end' ? '' : `, not ${quote(token)},`);

function fail(code: ErrorCode, message: string, { position }: { position: number }): never {
  throw new ExpressionError(code, message, position);
}
