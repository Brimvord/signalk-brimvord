# Changelog

This project follows [Semantic Versioning](https://semver.org).

## 0.1.0

First version.

- Pairing with a one-time code from the Brimvord portal.
- Catalog of the signals on board, with names, units and zones.
- Sends the signals selected in Brimvord: fast values at a fixed interval, slow values when they change, positions when the boat moves, and on/off values at once.
- Live preview of all signals while it is open in the portal.
- Stores up to 7 days locally when there is no contact, and reports what was lost beyond that.
- Status in the Signal K admin UI.
