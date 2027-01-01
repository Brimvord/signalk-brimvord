# Changelog

This project follows [Semantic Versioning](https://semver.org).

## 0.2.0

- Sends notifications from Signal K (`notifications.*`) to Brimvord when they are set, changed or removed, and all active ones at startup. They are stored locally during an outage, like measurements. This requires that Brimvord supports it, and nothing is sent until then.
- New setting **Send notifications from Signal K**, on by default.
- The status shows how many notifications were sent in the last hour, and whether Brimvord supports them.
- Contract v1 has a new endpoint, `POST /v1/notifications`, and `features.notifications` in the configuration.
- Added an engine for computed data points, with the kind `states`, and the format of the definitions in contract v1. The plugin does not use it yet.
- The engine has four more kinds: `logic` (true or false from conditions, with an explanation of the result), `sum`, `difference` and `expression` (a small expression language). Definitions of the kind `states` work as before.
- A computed data point now also starts again when one that it uses was changed, instead of keeping a result from the old definition.
- The engine has four kinds that depend on time: `duration`, `time_since`, `count` and `energy`, for today, the last 24 hours or the last 7 days. `createEngine` takes the time zone of the boat, and `maxGapS` decides how long a measurement is used when there is no newer one.
- `update` with an empty list gives what can be assumed until `now`: values that depend on time, and delays that have passed. These changes have `projected: true`, and are confirmed or corrected with the same `ts` by later measurements.
- `logic` and `expression` can have one delay to true and another to false (`onDelayS` and `offDelayS`), and `states` a delay for each state (`entryDelayS`). Definitions with only `minDurationS` work as before.

## 0.1.1

- The status says when the catalog could not be sent, and when the next attempt is. Before, it could say _Connected – no signals selected_ while Brimvord had not received any signals to select.
- The status also says when Brimvord did not accept the whole catalog.
- As a safeguard for large boats, the catalog is sent in parts of at most 200 signals, instead of 1000. If a part fails, only what is missing is sent again.
- The README and the package description say that Brimvord is in early development and requires an invitation.

## 0.1.0

First version.

- Pairing with a one-time code from the Brimvord portal.
- Catalog of the signals on board, with names, units and zones.
- Sends the signals selected in Brimvord: fast values at a fixed interval, slow values when they change, positions when the boat moves, and on/off values at once.
- Live preview of all signals while it is open in the portal.
- Stores up to 7 days locally when there is no contact, and reports what was lost beyond that.
- Status in the Signal K admin UI.
