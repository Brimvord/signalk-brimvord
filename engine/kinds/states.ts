import type { StatesDefinition } from '../types.ts';
import type { Issue, Kind, Step } from './kind.ts';

/** A new state that has not lasted long enough to take effect. */
type Pending = { state: string; since: number } | null;

export const states: Kind<StatesDefinition> = {
  accepts: ['number'],

  check({ output, params: { thresholds } }) {
    const issues: Issue[] = [];
    const keys = output.states.map((state) => state.key);
    keys.forEach((key, i) => {
      if (keys.indexOf(key) !== i) {
        issues.push({
          code: 'duplicate_key',
          path: `/output/states/${i}/key`,
          message: `the state key "${key}" is used more than once`,
        });
      }
    });
    if (thresholds.length !== keys.length - 1) {
      issues.push({
        code: 'threshold_count',
        path: '/params/thresholds',
        message: `${keys.length} states need ${keys.length - 1} thresholds, not ${thresholds.length}`,
      });
    }
    thresholds.forEach((threshold, i) => {
      if (i > 0 && threshold <= thresholds[i - 1]!) {
        issues.push({
          code: 'threshold_order',
          path: `/params/thresholds/${i}`,
          message: 'thresholds must be strictly increasing',
        });
      }
    });
    return issues;
  },

  signature: ({ output, params }) => [output.states.map((state) => state.key), params],

  step({ inputs: [input], output, params }, previous, inputs, ts) {
    const changes: Step['changes'] = [];
    let current = previous.value;
    let pending = previous.memory as Pending;
    const change = (value: string | null, at: number) => {
      changes.push({ value, ts: at });
      current = value;
      pending = null;
    };

    // The pending state lasted until this measurement, so it may have taken
    // effect on the way here.
    if (pending) {
      const due = pending.since + Math.round(params.minDurationS * 1000);
      if (due <= ts) change(pending.state, due);
    }

    const value = inputs[input!.key];
    if (typeof value !== 'number') {
      if (current !== null) change(null, ts);
      return { changes, memory: null };
    }

    const { thresholds, hysteresis } = params;
    const known = current !== null;
    let level = known ? output.states.findIndex((state) => state.key === current) : 0;
    while (level < thresholds.length && value >= thresholds[level]!) level++;
    while (known && level > 0 && value < thresholds[level - 1]! - hysteresis) level--;
    const wanted = output.states[level]!.key;

    if (wanted === current) pending = null;
    else if (!known || params.minDurationS === 0) change(wanted, ts);
    else if (pending?.state !== wanted) pending = { state: wanted, since: ts };
    return { changes, memory: pending };
  },
};
