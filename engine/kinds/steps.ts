import type { Delays, Json, Value } from '../types.ts';
import type { AnyDefinition, Inputs, Kind, Step } from './kind.ts';

interface Previous {
  value: Value;
  memory: Json;
}

/** A new value that has not lasted long enough to take effect. */
type Pending = { state: string | boolean; since: number } | null;

/**
 * A step where a new value takes effect when it has been wanted for as many seconds
 * as `delayS` gives for it. The first known value, and unknown, take effect at once.
 * `decide` gives the wanted value from the one that applies now.
 */
function hold(
  previous: Previous,
  delayS: (wanted: string | boolean) => number,
  ts: number,
  decide: (current: Value) => string | boolean | null,
): Step {
  const changes: Step['changes'] = [];
  let current = previous.value;
  let pending = previous.memory as Pending;

  // The pending value lasted until this measurement, so it may have taken effect
  // on the way here.
  if (pending) {
    const due = pending.since + Math.round(delayS(pending.state) * 1000);
    if (due <= ts) {
      changes.push({ value: pending.state, ts: due, held: true });
      current = pending.state;
      pending = null;
    }
  }

  const wanted = decide(current);
  if (wanted === current) pending = null;
  else if (wanted === null || current === null || delayS(wanted) === 0) {
    changes.push({ value: wanted, ts });
    pending = null;
  } else if (pending?.state !== wanted) pending = { state: wanted, since: ts };
  return { changes, memory: pending };
}

const DEFAULT_MAX_GAP_S = 600;

/** How long a measurement is used when there is no newer one. */
export const maxGapMs = ({ maxGapS = DEFAULT_MAX_GAP_S }: { maxGapS?: number }): number =>
  Math.round(maxGapS * 1000);

type HeldDefinition = AnyDefinition & { params: { maxGapS?: number } };

/** `step` and `complete` for a kind where a new value must last before it takes effect. */
export const held = <D extends HeldDefinition>(
  delayOf: (definition: D) => (wanted: string | boolean) => number,
  decide: (definition: D, current: Value, inputs: Inputs) => string | boolean | null,
): Required<Pick<Kind<D>, 'step' | 'complete'>> => ({
  step: (definition, previous, inputs, ts) =>
    hold(previous, delayOf(definition), ts, (current) => decide(definition, current, inputs)),

  complete(definition, { value, memory }, ts, inputsAt) {
    const pending = memory as Pending;
    if (pending) {
      const due = pending.since + Math.round(delayOf(definition)(pending.state) * 1000);
      if (due <= ts) {
        // Inputs that are too old are unknown, and must not decide the result.
        const inputs = inputsAt(due, maxGapMs(definition.params));
        if (decide(definition, value, inputs) === pending.state) {
          return { changes: [{ value: pending.state, ts: due }], memory: null };
        }
        return { changes: [], memory: null };
      }
    }
    return { changes: [], memory };
  },
});

/** The delay to true and to false, for `held`. */
export const delayTo =
  ({ minDurationS = 0, onDelayS = minDurationS, offDelayS = minDurationS }: Delays) =>
  (wanted: string | boolean): number =>
    wanted ? onDelayS : offDelayS;

/** A step where a number takes effect at once. Too large numbers are unknown. */
export function setNumber(previous: Previous, result: number | null, ts: number): Step {
  // Adding 0 turns -0 into 0, which is what it becomes in a saved state.
  const value = result !== null && Number.isFinite(result) ? result + 0 : null;
  return { changes: value === previous.value ? [] : [{ value, ts }], memory: null };
}
