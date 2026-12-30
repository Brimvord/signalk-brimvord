# Engine for computed data points

A computed data point is a value of your own, calculated from other values. For example, the power a heater draws can become the states _Off_, _Circulation_ and _Burner_. The engine takes the definitions and a stream of measurements, and tells when a computed value changes.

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
  const engine = createEngine(definitions, savedState);
  const changes = engine.update(measurements, new Date().toISOString());
  save(engine.getState());
}
```

All timestamps are RFC 3339 strings with a time zone, as in the API contract. Results are in UTC with milliseconds.

### `validateDefinitions(definitions)`

Returns a list of `{ index, id, code, path, message }`, which is empty when the definitions can be used. `index` is the position in the list, and `path` is a JSON Pointer within the definition.

| Code                | Meaning                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `schema`            | Does not follow the JSON Schema                                         |
| `unknown_kind`      | A kind this version of the engine does not have                         |
| `duplicate_id`      | Another definition has the same id                                      |
| `duplicate_key`     | Two inputs or two states have the same key                              |
| `unknown_reference` | `computedId` is not among the definitions                               |
| `cycle`             | The computed data point depends on itself, directly or through others   |
| `input_type`        | The input is a computed data point with a type that the kind cannot use |
| `threshold_count`   | The number of thresholds is not one fewer than the number of states     |
| `threshold_order`   | The thresholds are not strictly increasing                              |

### `createEngine(definitions, savedState?)`

Throws `InvalidDefinitionsError`, with the list in `errors`, if there are any errors. Pass all definitions that refer to each other together.

With a saved state the engine continues where it was. A definition that was changed starts again, and the others are not affected. Changing only names and labels does not count as a change, because it does not affect the result.

### `engine.update(measurements, now)`

Takes a list of `{ path, source, value, ts }` and returns every change as `{ id, value, ts, previous }`, sorted by time. A call can give several changes for the same data point. `value` is `null` when the result is unknown.

- Measurements are handled in the order of `ts`, whatever their order in the list. Those with the same `ts` are handled together.
- Computed data points are calculated in the order of their dependencies, so one can use the result of another in the same call.
- For each input, a measurement that is not newer than the last one is ignored. It is safe to send the same measurements again. Measurements that arrive late do not change the past.
- A measurement without a valid `ts`, or with a `ts` more than 5 minutes after `now`, is ignored. That is the only use of `now`.

### `engine.current()`

Returns `{ id, value, ts }` for every computed data point. `ts` is when the value last changed, or `null` if it never has.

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

## Rules for `states`

There is one input, which must be a number. The states are sorted from low to high, with one threshold between each pair.

- **Thresholds.** A threshold is the exclusive upper limit of the state below it. With the thresholds 10 and 200, the heater is off below 10 W, circulating from 10 W and burning from 200 W.
- **Hysteresis.** The state goes up when the value reaches the threshold, but down only when the value is below the threshold minus the hysteresis. Here the heater goes from _Circulation_ to _Off_ below 5 W. One step can pass several states.
- **Minimum duration.** A new state takes effect when it has been wanted for `minDurationS` seconds. If the value goes back before that, or a third state is wanted, the change is dropped. `ts` of the change is when the minimum duration was reached.
- **First value.** The first valid value gives a state at once, without a minimum duration.
- **Unknown.** A value that is not a finite number gives `null` at once. The next valid value then counts as a first value.

The minimum duration is counted in the time of the measurements. A value lasts until the next measurement of the same signal, and it takes that measurement to know that it lasted. A change that was due at 12:00:30 is therefore returned with `ts` 12:00:30 when the first measurement from 12:00:30 or later arrives. Time that passes without measurements changes nothing, because measurements can be delayed: the next one may show that the value went back in time.

## Adding a kind

1. Add the kind to `computed.definition.schema.json`, with its own `if`/`then` for `inputs`, `output` and `params`, and add examples.
2. Implement `Kind` from [`kinds/kind.ts`](kinds/kind.ts) in a file of its own, and register it in `index.ts`.
3. Run `npm run build`. It updates `schema.js`, which is generated from the schema and committed.

`npm test` runs the tests in Node.js, and `npm run test:deno` runs the same tests in Deno.
