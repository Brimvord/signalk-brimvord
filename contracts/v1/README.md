# Brimvord agent API v1

This is the contract between the agent on board (the `signalk-brimvord` Signal K plugin) and the Brimvord API. The JSON Schemas in this directory (draft 2020-12) are the single source of truth. The server validates against the same version.

The base URL is configured in the plugin and is not part of the contract. All paths below are relative to it.

## Endpoints

| Method | Path                | Auth   | Request schema                      | Response schema                      |
| ------ | ------------------- | ------ | ----------------------------------- | ------------------------------------ |
| POST   | `/v1/pair`          | none   | `pair.request.schema.json`          | `pair.response.schema.json`          |
| POST   | `/v1/ingest`        | device | `ingest.request.schema.json`        | `ingest.response.schema.json`        |
| POST   | `/v1/catalog`       | device | `catalog.request.schema.json`       | `catalog.response.schema.json`       |
| POST   | `/v1/notifications` | device | `notifications.request.schema.json` | `notifications.response.schema.json` |
| GET    | `/v1/config`        | device | none                                | `config.response.schema.json`        |

Every 4xx and 5xx response has a body that follows `error.schema.json`. `common.schema.json` holds shared definitions.

The boat always initiates the connection. The server never connects to the boat.

### POST /v1/pair

The boat owner creates a one-time pairing code in the Brimvord portal, for example `K7M2-X9QP`. The code is valid for 10 minutes and can be used once. The owner enters it in the plugin settings. The agent trims whitespace, converts it to upper case and sends it together with information about itself. The response contains a long-lived device token.

- Store the token securely and never log it. Only a hash of it is stored on the server.
- The device never chooses which boat it belongs to. The server derives the boat from the token.
- An unknown, used or expired code gives 400. Do not retry: the owner must create a new code.

### POST /v1/ingest

Sends a batch of measurements and positions.

- `batch_id` is a UUID that identifies the batch. A retry of the same batch must reuse the same `batch_id` and the same content.
- A measurement is identified by boat, `path`, `source` and `ts`. Items that are sent again are stored only once and counted as `duplicates`. Retries are therefore always safe.
- `ts` is when the value was measured on board, not when it was sent.
- `value` is a number, boolean, string or object, as Signal K delivers it. Numbers are in SI units (for example K, V, A, W, ratio 0–1, rad, m/s), exactly as in Signal K.
- `navigation.position` is never sent as a measurement. Positions go in `positions`. `lat` and `lon` are decimal degrees (WGS84), exactly as Signal K delivers `navigation.position` (latitude −90 to 90, positive north; longitude −180 to 180, positive east). `sog` is in m/s. Only `cog` and `heading` (both true) are in radians, 0 ≤ x < 2π.
- `dropped` reports items that were discarded from the onboard buffer, for example when it reached its limit. Report each loss once.
- A 200 response can contain `rejected` items, identified by their index in `measurements` or `positions`. They are invalid and must not be retried. The rest of the batch is stored.

### POST /v1/catalog

Describes the signals that are available on board, with metadata from Signal K (`units`, `description`, `displayName`, `zones`) and optionally the latest value and when it was last seen.

- A signal is identified by `path` and `source` together, because several devices can send the same path.
- Signals are upserted. Signals missing from a request are not removed, so a large catalog can be split over several requests.
- `value` is kept only as the latest value. It is never stored as history.

### POST /v1/notifications

Sends notifications from Signal K (`notifications.*`), so that they can be shown away from the boat too. The agent sends only when the configuration has `features.notifications` set to `true`.

- A notification is identified by boat, `path` and `source` together. Each item holds its complete content at `ts`. `batch_id` works as in `/v1/ingest`.
- `state` is the state in Signal K, or `null` when the notification was removed there. `message` is then empty and `method` an empty list. Removing a notification the server does not know is not an error.
- Signal K Server replaces a removed notification with one that is `normal`, without message and method. The agent sends that as `null` too.
- An item is sent when `state`, `message` or `method` changes. The agent also sends all active notifications (`alert`, `warn`, `alarm` and `emergency`) when it starts, and when `features.notifications` becomes `true`. They look like other items, so the server must compare with what it has before it alerts anyone. `ts` can be old.
- Signal K forgets its notifications when it restarts. An active notification that has not come back 5 minutes after the agent started is sent as removed.
- Items within a batch are in the order they happened. Batches are not: after an outage new items go before stored ones. The newest `ts` is the current state, and the later item in the list when two are equal.
- An item that is equal to a stored one in every field is counted as one of the `duplicates`. Retries are therefore always safe.
- `dropped` and `rejected` work as in `/v1/ingest`.

### GET /v1/config

Returns the selected signals, intervals and whether a live preview is active.

- The agent polls every 30 seconds and sends `If-None-Match` with the `ETag` from the previous response. An unchanged configuration gives 304 with no body.
- Signals that are not listed are off. The agent subscribes only to signals with level `live` or `history`.
  - `off`: not sent.
  - `live`: sent to `/v1/ingest`. Only the latest value is stored.
  - `history`: sent to `/v1/ingest` and stored as a time series.
- `interval_s` is the default interval for fast values. A signal can override it with its own `interval_s` and a `deadband` (minimum change, in the signal's SI unit, before a slow value is sent again).
- `preview.active` is true while the boat owner has a live preview open in the portal, until `preview.until`. The endpoint for preview values will be added to v1 later.
- `features` says what the server supports beyond the first version of v1. The agent uses a feature only when it is `true`, so a server that does not know a feature never receives data it would refuse.
  - `notifications`: the agent sends to `/v1/notifications`.

## Computed data points

`computed.definition.schema.json` defines a value that is calculated from other values, for example states from a power, or a sum. No endpoint uses it yet. The rules are in the [README of the engine](../../engine/README.md), which also checks what JSON Schema cannot express.

- `kind` decides what `inputs`, `output` and `params` contain. The kinds are `states`, `logic`, `sum`, `difference`, `expression`, `duration`, `time_since`, `count` and `energy`.
- `params` can get new optional fields. An engine that does not know a field must reject the definition too.
- New kinds are compatible changes. An engine that does not know a kind must reject the definition, and never guess.

## Authentication

Every request except `POST /v1/pair` carries the device token:

```
Authorization: Bearer <device token>
```

The token can be revoked from the portal at any time.

## Only vessels.self

The agent sends only data about its own vessel (`vessels.self` in Signal K). Paths are relative to the vessel, for example `electrical.batteries.279.voltage`, and never start with `vessels.`. AIS targets and other vessels are never sent. The schemas reject paths that start with `vessels.`.

## Requests

- Bodies are JSON with `Content-Type: application/json`.
- Requests may be compressed with `Content-Encoding: gzip`.
- At most 5000 items per request: measurements and positions together for `/v1/ingest`, notifications for `/v1/notifications`, signals for `/v1/catalog`.
- At most 1 MB (1,048,576 bytes) uncompressed body per request.
- All timestamps are RFC 3339 with an explicit time zone, for example `2026-12-21T10:00:00Z` or `2026-12-21T11:00:00+01:00`.

## Status codes and how the agent reacts

| Status | Meaning                  | Agent reaction                                                                                       |
| ------ | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| 200    | OK                       | Done. For ingest and notifications, drop the batch from the buffer (rejected items are not retried). |
| 304    | Configuration unchanged  | Keep the current configuration.                                                                      |
| 400    | Invalid request          | Do not retry. Log the error and drop the request.                                                    |
| 401    | Token missing or revoked | Stop all requests, delete the token and show that the device must be paired again.                   |
| 413    | Request too large        | Split the request into smaller ones and send them.                                                   |
| 429    | Too many requests        | Retry with exponential backoff and jitter. Respect `Retry-After` when present.                       |
| 5xx    | Temporary server error   | Retry with exponential backoff and jitter. Respect `Retry-After` when present.                       |

Network errors and timeouts are handled like 5xx. Data waiting to be sent stays in the onboard buffer while the agent retries.

Recommended backoff: start at 1 second, double on every failure up to 5 minutes, and wait a random time between zero and the current delay (full jitter). Reset after a successful request.

## Compatibility

- v1 is never changed incompatibly once released. Breaking changes go to `/v2/` next to `/v1/`, and `/v1/` keeps working.
- Compatible changes in v1 are new endpoints, new optional fields in requests, and new fields in responses.
- Requests are strict: unknown fields are rejected. Responses are open: the agent must ignore fields it does not know.
- The `$id` URLs in the schemas are identifiers. Validators resolve them locally and never fetch them.

## Examples

`examples/<schema>/valid/` holds payloads that must pass the schema, and `examples/<schema>/invalid/` holds payloads that must fail. They are checked by `npm test`.
