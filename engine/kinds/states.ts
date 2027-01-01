import type { StatesDefinition } from '../types.ts';
import type { Issue, Kind } from './kind.ts';
import { held } from './steps.ts';

export const states: Kind<StatesDefinition> = {
  accepts: ['number'],

  check({ output, params: { thresholds, entryDelayS = {} } }) {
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
    for (const key of Object.keys(entryDelayS)) {
      if (!keys.includes(key)) {
        issues.push({
          code: 'unknown_state',
          path: `/params/entryDelayS/${key}`,
          message: `there is no state "${key}", only ${keys.join(', ')}`,
        });
      }
    }
    return issues;
  },

  // maxGapS only affects what is projected from the state.
  signature: ({ output, params: { maxGapS: _, ...params } }) => [
    output.states.map((state) => state.key),
    params,
  ],

  ...held<StatesDefinition>(
    ({ params: { minDurationS, entryDelayS = {} } }) =>
      (state) =>
        Object.entries(entryDelayS).find(([key]) => key === state)?.[1] ?? minDurationS,
    ({ inputs: [input], output, params: { thresholds, hysteresis } }, current, inputs) => {
      const value = inputs[input!.key];
      if (typeof value !== 'number') return null;

      const known = current !== null;
      let level = known ? output.states.findIndex((state) => state.key === current) : 0;
      while (level < thresholds.length && value >= thresholds[level]!) level++;
      while (known && level > 0 && value < thresholds[level - 1]! - hysteresis) level--;
      return output.states[level]!.key;
    },
  ),
};
