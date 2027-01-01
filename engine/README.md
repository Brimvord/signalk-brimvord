# Engine for computed data points

A computed data point is a value of your own, calculated from other values. For example, the power a heater draws can become the states _Off_, _Circulation_ and _Burner_. Others are true or false from a set of conditions, a sum, a difference, or the result of an expression. They can also follow time, such as how long the burner has been on today. The engine takes the definitions and a stream of measurements, and tells when a computed value changes.

The same engine is meant to run in two places: in the cloud, where the results are stored like any other data point, and on board in the plugin, where they are available without an internet connection. The plugin does not use it yet.

Therefore the engine

- runs unchanged in Node.js and Deno, straight from the TypeScript source, without a build
- has no dependencies, and uses no files, network or database
- never reads the clock: all time comes from the measurements and the `now` argument

It is not published to npm.

## Usage

```ts
import { createEngine, validateDefinitions } from './engine/index.ts';

const errors = validateDefinitions(definitions);
if (errors.length === 0) {
  const engine = createEngine(definitions, savedState, { timeZone: 'Europe/Oslo' });
  const changes = engine.update(measurements, new Date().toISOString());
  save(engine.getState());
}
```

All timestamps are RFC 3339 strings with a time zone, as in the API contract. Results are in UTC with milliseconds.

### `validateDefinitions(definitions)`

Returns a list of `{ index, id, code, path, message }`, which is empty when the definitions can be used. `index` is the position in the list, and `path` is a JSON Pointer within the definition, for example `/params/conditions/1/value`. Errors in an expression also have `position`, the character where the error is, counted from 1. Only the first error in an expression is returned.

| Code                | Meaning                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| `schema`            | Does not follow the JSON Schema                                                |
| `unknown_kind`      | A kind this version of the engine does not have                                |
| `duplicate_id`      | Another definition has the same id                                             |
| `duplicate_key`     | Two inputs or two states have the same key                                     |
| `unknown_reference` | `computedId` is not among the definitions                                      |
| `cycle`             | The computed data point depends on itself, directly or through others          |
| `input_type`        | The input has a type that the kind cannot use. A signal is a number            |
| `threshold_count`   | The number of thresholds is not one fewer than the number of states            |
| `threshold_order`   | The thresholds are not strictly increasing                                     |
| `unknown_input`     | A condition uses a key that is not among the inputs                            |
| `condition_type`    | `op`, `value` or `stateKey` does not fit the type of the input                 |
| `unknown_state`     | A state is used that the input, or for `entryDelayS` the output, does not have |
| `reserved_key`      | An input to an expression has a word of the language as its key                |
| `expression_syntax` | The expression cannot be read, or has too many levels                          |
| `unknown_name`      | The expression uses a name that is neither an input nor a function             |
| `expression_type`   | A type in the expression does not fit, or the result is not what `output` says |

### `createEngine(definitions, savedState?, { timeZone }?)`

`timeZone` is the time zone of the boat as an IANA name, for example `Europe/Oslo`. It decides when [`today`](#periods) starts, and is `UTC` when it is not given. An unknown name throws `RangeError`. It can be changed without starting anything again.

Throws `InvalidDefinitionsError`, with the list in `errors`, if there are any errors. Pass all definitions that refer to each other together.

With a saved state the engine continues where it was. A definition that was changed starts again, and so do those that use it, directly or through others. The rest are not affected. Changing only names, labels, units and `outputIntervalS` does not count as a change, because it does not affect the result.

### `engine.update(measurements, now)`

Takes a list of `{ path, source, value, ts }` and returns every change as `{ id, value, ts, previous }`, sorted by time. A call can give several changes for the same data point. `value` is `null` when the result is unknown. For `logic` there is also an [`explanation`](#explanation), and for the kinds that depend on time there is [another one](#unknown-time).

- Measurements are handled in the order of `ts`, whatever their order in the list. Those with the same `ts` are handled together.
- Computed data points are calculated in the order of their dependencies, so one can use the result of another in the same call.
- For each input, a measurement that is not newer than the last one is ignored. It is safe to send the same measurements again. Measurements that arrive late do not change the past.
- A measurement without a valid `ts`, or with a `ts` more than 5 minutes after `now`, is ignored.
- An empty list gives what can be [assumed](#when-time-passes-without-measurements) until `now`. Nothing else uses `now`.
- Changes that are assumed have `projected: true`. They are followed by another change with the same `id` and `ts`, so the last one for each must apply.

### `engine.current()`

Returns `{ id, value, ts }` for every computed data point. `ts` is when the value last changed, or `null` if it never has. `explanation` is as in a change, but left out for the kinds that depend on time until there has been a measurement.

### `engine.getState()`

Returns the whole state as plain JSON: the last inputs, the current values and pending changes. Store it, and pass it to `createEngine` after a restart. The content is internal to the engine.

## Format

The definition is part of the API contract: [`computed.definition.schema.json`](../contracts/v1/computed.definition.schema.json). This one follows a Kabola heater by the power it draws:

```json
{
  "id": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c01",
  "name": "Kabola",
  "kind": "states",
  "inputs": [
    {
      "key": "power",
      "path": "electrical.inverters.290.acout.power",
      "source": "venus.com.victronenergy.inverter.290"
    }
  ],
  "output": {
    "type": "state",
    "states": [
      { "key": "off", "label": "Off" },
      { "key": "circulation", "label": "Circulation" },
      { "key": "burner", "label": "Burner" }
    ]
  },
  "params": { "thresholds": [10, 200], "hysteresis": 5, "minDurationS": 30 }
}
```

An input is either a Signal K signal (`path` and `source`) or another computed data point (`computedId`). `kind` decides what `output` and `params` contain. All numbers are in SI units.

| Kind         | Inputs             | Output                | `params`                                                                                            |
| ------------ | ------------------ | --------------------- | --------------------------------------------------------------------------------------------------- |
| `states`     | 1 number           | `state`               | `thresholds`, `hysteresis`, `minDurationS`, `entryDelayS`?, `maxGapS`?                              |
| `logic`      | 1–50 of any type   | `boolean`             | `combine`, `conditions`, [delays](#delay-to-true-and-to-false), `maxGapS`?                          |
| `sum`        | 2–20 numbers       | `number`              | `{}`                                                                                                |
| `difference` | 2 numbers          | `number`              | `{}`                                                                                                |
| `expression` | 1–50 of any type   | `number` or `boolean` | `expression`, and [delays](#delay-to-true-and-to-false) and `maxGapS`? when the output is `boolean` |
| `duration`   | 1 state or boolean | `number`, `s`         | `stateKey` or `value`, `period`, `maxGapS`?, `outputIntervalS`?                                     |
| `time_since` | 1 state or boolean | `number`, `s`         | `stateKey` or `value`, `maxGapS`?, `outputIntervalS`?                                               |
| `count`      | 1 state or boolean | `number`, no unit     | `stateKey` or `value`, `period`, `maxGapS`?, `outputIntervalS`?                                     |
| `energy`     | 1 number, in W     | `number`, `J`         | `period`, `maxGapS`?, `outputIntervalS`?                                                            |

`?` marks what can be left out.

The output is `{ "type": "state", "states": [...] }`, `{ "type": "boolean" }` or `{ "type": "number", "unit": "l" }`. The unit is a text for display, and can be empty. The engine does not check it, or that the inputs have the same unit.

The type of an input follows from the definitions: a signal is a number, and a computed data point has the type of its output. A signal value that is not a finite number is unknown, also when it is true, false or a text.

## Rules for `states`

There is one input, which must be a number. The states are sorted from low to high, with one threshold between each pair.

- **Thresholds.** A threshold is the exclusive upper limit of the state below it. With the thresholds 10 and 200, the heater is off below 10 W, circulating from 10 W and burning from 200 W.
- **Hysteresis.** The state goes up when the value reaches the threshold, but down only when the value is below the threshold minus the hysteresis. Here the heater goes from _Circulation_ to _Off_ below 5 W. One step can pass several states.
- **Minimum duration.** A new state takes effect when it has been wanted for `minDurationS` seconds. If the value goes back before that, or a third state is wanted, the change is dropped. `ts` of the change is when the minimum duration was reached.
- **Delay into a state.** `entryDelayS` has another delay for some of the states, and is used instead of `minDurationS` for a change to them. With `"entryDelayS": { "off": 300 }` the heater must have been off for 5 minutes before it is _Off_, while other changes take 30 seconds.
- **First value.** The first valid value gives a state at once, without a minimum duration.
- **Unknown.** A value that is not a finite number gives `null` at once. The next valid value then counts as a first value.

The minimum duration is counted in the time of the measurements. A value lasts until the next measurement of the same signal, and it takes that measurement to know that it lasted. A change that was due at 12:00:30 is therefore returned with `ts` 12:00:30 when the first measurement from 12:00:30 or later arrives. Before that, an empty update can [assume](#when-time-passes-without-measurements) it.

With several inputs, a measurement of any of them moves the time forward.

## Rules for `logic`

The result is true or false, from a list of conditions. This one is true when the heater is not off and it is above freezing outside:

```json
{
  "id": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c03",
  "name": "All OK",
  "kind": "logic",
  "inputs": [
    { "key": "kabola", "computedId": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c01" },
    {
      "key": "outside",
      "path": "environment.outside.temperature",
      "source": "venus.com.victronenergy.temperature.24"
    }
  ],
  "output": { "type": "boolean" },
  "params": {
    "combine": "all",
    "conditions": [
      { "input": "kabola", "op": "is", "value": "off", "not": true },
      { "input": "outside", "op": "gt", "value": 273.15 }
    ],
    "minDurationS": 0
  }
}
```

- **Conditions.** `input` is the key of an input. A number is compared with `gt`, `gte`, `lt`, `lte`, `eq` or `neq`. For a state, `op` is `is` and `value` is the key of the state. For true or false, `op` is `is` and `value` is `true` or `false`. `"not": true` reverses the result of the condition.
- **Combining.** `all` is true when every condition is true, and `any` when at least one is.
- **Minimum duration.** As for `states`: a new result takes effect when it has lasted for `minDurationS` seconds. The first known result, and unknown, take effect at once.

### Delay to true and to false

`onDelayS` is how long a result must have been true before it takes effect, and `offDelayS` how long it must have been false. Each is used instead of `minDurationS` in its direction, so `minDurationS` alone is the same delay both ways. With at least one of them `minDurationS` can be left out, and is then 0.

This one is true when the burner has been off for 30 minutes, and false as soon as it starts:

```json
{
  "id": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c20",
  "name": "Kabola stopped",
  "kind": "logic",
  "inputs": [{ "key": "kabola", "computedId": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c01" }],
  "output": { "type": "boolean" },
  "params": {
    "combine": "all",
    "conditions": [{ "input": "kabola", "op": "is", "value": "burner", "not": true }],
    "onDelayS": 1800,
    "offDelayS": 0
  }
}
```

A delay is counted as the minimum duration for [`states`](#rules-for-states), and an empty update can assume that it has passed.

### Three-valued logic

A condition is true, false or unknown (`null`). It is unknown when its input is, also with `not`. The result is unknown only when the unknown conditions could change it:

| Conditions       | `all`   | `any`   |
| ---------------- | ------- | ------- |
| true, true       | true    | true    |
| true, false      | false   | true    |
| false, false     | false   | false   |
| true, unknown    | unknown | true    |
| false, unknown   | false   | unknown |
| unknown, unknown | unknown | unknown |

### Explanation

Every change and every current value of the kind `logic` has `explanation`, with one item for each condition:

```json
[
  { "condition": 0, "result": true, "value": "burner" },
  { "condition": 1, "result": false, "value": 271.4 }
]
```

`condition` is the position in `conditions`, counted from 0. `result` is after `not`, and `null` when unknown. `value` is the value of the input that was used.

In a change, the explanation is of the values that gave the new result. When a minimum duration passed, those are the values that applied until then, and not the measurement that showed it. In `engine.current()` it is of the latest values. While a new result waits for the minimum duration, it can therefore say something else than `value`.

## Rules for `sum` and `difference`

`sum` adds all inputs. `difference` is the first input minus the second. If an input is unknown, so is the result, so that a sum is never too low without showing it.

## Rules for `expression`

The result is calculated from a text with at most 500 characters, for example `round(voltage * current, 1)` or `kabola == "burner" and outside < 273.15`. The text is read by a parser of its own, and never run as code. Nothing but the inputs and what is listed here can be used.

```
expression = and-part { "or" and-part }
and-part   = not-part { "and" not-part }
not-part   = "not" not-part | comparison
comparison = sum [ ( "<" | "<=" | ">" | ">=" | "==" | "!=" ) sum ]
sum        = product { ( "+" | "-" ) product }
product    = signed { ( "*" | "/" | "%" ) signed }
signed     = ( "+" | "-" ) signed | value
value      = number | state | "true" | "false" | input
           | function "(" expression { "," expression } ")"
           | "(" expression ")"
```

- **Numbers** have a decimal point, and can have an exponent: `273.15`, `1.5e3`.
- **Inputs** are written with their key. `and`, `or`, `not`, `true` and `false` cannot be keys. Upper and lower case are different.
- **States** are compared with `==` or `!=` and the key of the state in double quotes: `kabola == "burner"`. A state cannot be used in any other way.
- **Types** are checked when the definition is validated. A number is never used as true or false, or the other way around. `==` and `!=` need the same type on both sides.
- **Comparisons** cannot be chained: write `x > 1 and x < 5`.
- **Levels.** Parentheses, function calls, signs and `not` can be at most 32 levels inside each other.
- **Remainder.** `%` has the sign of the number to the left: `-7 % 4` is −3.

| Function                           | Result                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `abs(x)`                           | `x` without its sign                                                                                                                                   |
| `min(a, b, ...)`, `max(a, b, ...)` | The lowest and the highest of two or more numbers                                                                                                      |
| `round(x, n)`                      | `x` with `n` decimals, and halves away from zero. `n` is a whole number from -10 to 10, written in the expression. `round(x, -2)` gives whole hundreds |
| `clamp(x, lo, hi)`                 | `x`, but not lower than `lo` or higher than `hi`                                                                                                       |
| `if(condition, a, b)`              | `a` when the condition is true, and `b` when it is false. Both must be numbers, or both true or false                                                  |

**Unknown** spreads: a calculation, comparison or function with an unknown value is unknown. The exceptions are where the rest decides the result: `and` and `or` follow the [three-valued logic](#three-valued-logic), as `all` and `any`, and `if` only depends on the condition and the one that is chosen. Division by zero, `% 0` and results that are too large for a number are unknown.

A result that is true or false has a minimum duration or delays, as for `logic`. A number takes effect at once.

## Values that depend on time

`duration`, `time_since`, `count` and `energy` have one input. Except for `energy`, it is a state or true or false, and the definition says which state to follow: `stateKey` is the key of a state, and `value` is `true` or `false`. A signal is a number, so it must go through `states`, `logic` or `expression` first. This is how long the burner has been on today:

```json
{
  "id": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c21",
  "name": "Burner today",
  "kind": "duration",
  "inputs": [{ "key": "kabola", "computedId": "5f0c2a52-6b0e-4c5e-9d43-0a8f6f7f1c01" }],
  "output": { "type": "number", "unit": "s" },
  "params": { "stateKey": "burner", "period": "today" }
}
```

- **`duration`** is the time in the state during the period, in seconds.
- **`time_since`** is the time since the input was last in the state, in seconds. It is 0 while the input is in the state, and `null` until that has happened once. It is also `null` when the last measurement is `maxGapS` old. It has no period.
- **`count`** is how many times the input went into the state during the period. The first known value is not counted, because nobody knows how long it has lasted. If the state is the same before and after an unknown time, it is not counted either.
- **`energy`** is the energy from a power in W during the period, in joules. The power between two measurements is taken to change evenly (the trapezoidal rule). When there are more than `maxGapS` seconds between them, or one of them is unknown, all of that time is unknown.

`maxGapS` is how long a measurement is used when there is no newer one, 600 seconds if not given. For the kinds that follow a state, the time after that is unknown until the next measurement. A signal that is only sent when it changes needs a larger `maxGapS`, up to 86400.

### Periods

| `period`  | From                                          | Precision               |
| --------- | --------------------------------------------- | ----------------------- |
| `today`   | Midnight in the time zone given to the engine | Exact                   |
| `last24h` | 24 hours ago                                  | ±5 minutes at the start |
| `last7d`  | 7 × 24 hours ago                              | ±5 minutes at the start |

`today` is 0 at local midnight. That is also right when daylight saving time begins or ends, and the day has 23 or 25 hours.

Measurements are not kept. The engine adds them up in buckets of 5 minutes, at most 2016 for 7 days, so that the state stays small. When the period starts in the middle of a bucket, `duration` and `energy` use the same part of what is in it, and `count` all of it. That is the reason for the precision of ±5 minutes. Equal buckets after each other are stored as one. A `last7d` takes a few kB when it follows a state that changes now and then, about 25 kB for an energy, and always less than 50 kB.

### Changes that only come from time passing

Time alone gives at most one change of a value for every `outputIntervalS` seconds (60 if not given), so that it is not stored again with each call. It is less often when the last measurement is old: at most once per 2 % of its age, which is 72 seconds after one hour. A change also comes at once when the input goes into or out of the state, or for `energy` becomes known or unknown, and at local midnight for `today`. What uses `time_since`, for example in a condition, therefore sees it grow in steps of `outputIntervalS`.

### Unknown time

The value is a number also when the input was unknown for a part of the period, but that time is not in it. Every change and every current value has `explanation` with how long it was, in seconds:

```json
{ "unknownS": 5400 }
```

That includes the time before the first measurement, so a new `last7d` starts with almost 7 days of unknown time. For `time_since` it is the unknown part of the time since the input was last in the state.

## When time passes without measurements

Call `engine.update([], now)` regularly, for example every minute, also when nothing has been received. It gives what can be assumed until `now`, from the last measurements:

- The values that depend on time are calculated as if the inputs have been the same, for at most `maxGapS` (600 seconds if not given).
- A minimum duration or a delay passes, whatever the age of the last measurement. With `maxGapS` in `states`, `logic` or an `expression` that is true or false, it passes only when the inputs that decide the result were measured less than that before the change was due. It then makes no difference how often there are empty updates, or if the inputs become too old later.
- What uses these values is calculated from them.

An update with measurements moves the values that depend on time to the time of the latest measurement, of any signal. It does not make delays pass for other inputs.

What is assumed has `projected: true`, in changes and in `engine.current()`:

```json
{
  "id": "...",
  "value": true,
  "ts": "2026-01-10T12:40:00.000Z",
  "previous": false,
  "projected": true
}
```

It is never used as if it was measured. When there are new measurements, all of it is calculated again:

- Measurements that were delayed are counted at the time they were made, and give changes with that `ts`.
- If an assumed change turns out to be different, there is a new one **with the same `ts`** and the right value. It can still have `projected: true`, when the measurements have not come that far.
- When they have, every assumed change gets a final one with the same `ts` and without `projected`, also if it was right.

Store the changes by `id` and `ts`, and let the last one apply. What is stored is then the same as if the measurements had not been delayed. When an assumed change is taken back or confirmed without being a change, `previous` is the same as `value`.

## Adding a kind

1. Add the kind to `computed.definition.schema.json`, with its own `if`/`then` for `inputs`, `output` and `params`, and add examples.
2. Implement `Kind` from [`kinds/kind.ts`](kinds/kind.ts) in a file of its own, and register it in `index.ts`.
3. Run `npm run build`. It updates `schema.js`, which is generated from the schema and committed.

`npm test` runs the tests in Node.js, and `npm run test:deno` runs the same tests in Deno.
