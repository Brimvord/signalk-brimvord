// What can be assumed about the time after the last measurements. It is calculated
// from the saved state and never added to it, so that later measurements decide.

import type { AnyDefinition, Inputs, Kind, Step } from './kinds/kind.ts';
import type { Calendar } from './time-zone.ts';
import type { Explanation, Horizon, Json, SavedComputed, Value } from './types.ts';

/** A computed data point, as far as it matters here. */
export interface Source {
  definition: AnyDefinition;
  kind: Kind;
  state: SavedComputed;
  /** The computed data points that it uses, by the key of the input. */
  sources: ReadonlyMap<string, Source>;
}

/** The value at a time. */
export interface Result {
  ts: number;
  value: Value;
  previous: Value;
  explanation: Explanation | undefined;
}

export interface Projection {
  /** The changes, and the values at the times of those that were given before. In order. */
  results: Result[];
  value: Value;
  changedAt: number | null;
  explanation: Explanation | undefined;
}

/**
 * How far the changes that were given before have been calculated, for those that do
 * not use other assumed changes. It only saves time, and is not in the saved state.
 */
const calculated = new WeakMap<
  SavedComputed,
  Pick<Projection, 'results' | 'value' | 'changedAt'> & { memory: Json; until: number }
>();

/**
 * Calculates what can be assumed until the horizon. The result has only those where
 * there is something. `order` has every computed data point after those it uses.
 */
export function project<S extends Source>(
  order: readonly S[],
  horizon: Horizon | undefined,
  calendar: Calendar,
): Map<Source, Projection> & Map<S, Projection> {
  const projections = new Map<Source, Projection>();
  if (horizon) {
    for (const node of order) {
      const projection = projectOne(node, horizon, calendar, projections);
      if (projection) projections.set(node, projection);
    }
  }
  return projections as Map<Source, Projection> & Map<S, Projection>;
}

function projectOne(
  { definition, kind, state, sources }: Source,
  horizon: Horizon,
  calendar: Calendar,
  projections: ReadonlyMap<Source, Projection>,
): Projection | null {
  const clock = state.clock ?? -Infinity;
  // The same times as before, so that the same measurements give the same again.
  const given = new Set((state.projected ?? []).map(([ts]) => ts));
  const events = [...sources].flatMap(([key, source]) =>
    (projections.get(source)?.results ?? [])
      .filter(({ value, previous }) => value !== previous)
      .map(({ ts, value }) => ({ key, value, ts: Math.max(ts, clock) })),
  );
  const times = [...new Set([...given, ...events.map(({ ts }) => ts)])].sort((a, b) => a - b);
  const now = (kind.sample ? horizon.timed : horizon.delays) ?? -Infinity;
  const canChange = kind.sample || (kind.complete && state.memory !== null);
  if (times.length === 0 && !(canChange && now > clock)) return null;

  const before = events.length === 0 ? calculated.get(state) : undefined;
  let { value, changedAt } = before ?? state;
  // A step can write to the memory. Without one it is only replaced.
  let memory = events.length > 0 ? copy(state.memory) : (before ?? state).memory;
  const inputs = inputValues(definition, state);
  const inputsAt = (ts: number, maxGapMs: number): Inputs =>
    Object.fromEntries(
      definition.inputs.map(({ key }) => {
        const measured = state.inputs[key];
        return [key, measured && ts - measured.ts < maxGapMs ? inputs[key]! : null];
      }),
    );
  const explain = () => kind.explain?.(definition, inputs, memory);

  const results = new Map(before?.results.map((result) => [result.ts, result]));
  const apply = (step: Step | undefined) => {
    if (!step) return;
    memory = step.memory;
    for (const change of step.changes) {
      const { ts, explanation = explain() } = change;
      const previous = results.get(ts)?.previous ?? value;
      results.set(ts, { ts, value: change.value, previous, explanation });
      if (change.value !== value) changedAt = ts;
      value = change.value;
    }
  };

  for (const ts of times) {
    if (before && ts <= before.until) continue;
    apply(kind.complete?.(definition, { value, memory }, ts, inputsAt));
    const input = events.filter((event) => event.ts === ts);
    for (const event of input) inputs[event.key] = event.value;
    if (input.length > 0) {
      const context = { calendar, projected: true, samples: given.has(ts) ? [ts] : [] };
      apply(kind.step(definition, { value, memory }, inputs, ts, context));
    } else {
      apply(kind.sample?.(definition, { value, memory }, ts, calendar, true));
    }
    if (given.has(ts) && !results.has(ts)) {
      results.set(ts, { ts, value, previous: value, explanation: explain() });
    }
  }
  if (events.length === 0 && times.length > 0) {
    const until = times.at(-1)!;
    calculated.set(state, { results: [...results.values()], value, changedAt, memory, until });
  }
  if (now > Math.max(clock, times.at(-1) ?? clock)) {
    apply(kind.complete?.(definition, { value, memory }, now, inputsAt));
    apply(kind.sample?.(definition, { value, memory }, now, calendar, false));
  }
  return {
    results: [...results.values()].sort((a, b) => a.ts - b.ts),
    value,
    changedAt,
    explanation: explain(),
  };
}

export function inputValues(
  definition: AnyDefinition,
  state: SavedComputed,
): { [key: string]: Value } {
  const inputs: { [key: string]: Value } = {};
  for (const { key } of definition.inputs) inputs[key] = state.inputs[key]?.value ?? null;
  return inputs;
}

/**
 * Returns the results that are new or not the same as before, and remembers them in
 * the state until there are measurements from after them.
 */
export function takeNew(state: SavedComputed, results: readonly Result[]): Result[] {
  const given = new Map(state.projected);
  const projected: [number, Value][] = [];
  const found: Result[] = [];
  for (const result of results) {
    const { ts, value, previous } = result;
    const isNew = given.has(ts) ? given.get(ts) !== value : value !== previous;
    if (isNew) found.push(result);
    if (isNew || given.has(ts)) projected.push([ts, value]);
  }
  if (projected.length > 0) state.projected = projected;
  return found;
}

/** Removes the assumed changes until `ts` from the state, and returns their times. */
export function takeUntil(state: SavedComputed, ts: number): number[] {
  calculated.delete(state); // there is a new measurement
  const { projected = [] } = state;
  const taken = projected.filter(([at]) => at <= ts).map(([at]) => at);
  if (taken.length > 0) state.projected = projected.slice(taken.length);
  if (state.projected?.length === 0) delete state.projected;
  return taken;
}

export const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
