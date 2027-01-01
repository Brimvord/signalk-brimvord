# signalk-brimvord

A [Signal K](https://signalk.org) plugin that sends selected data from your boat to [Brimvord](https://brimvord.com), a cloud service for monitoring a boat remotely and sharing its data with family and friends.

> **Brimvord is in early development and is not a finished product.** For now you need an invitation to use it, and the plugin does nothing useful without one. Expect changes and faults, and do not rely on Brimvord for the safety of the boat.

The plugin runs on the boat, in a Signal K server (for example on a Victron Cerbo GX with Venus OS Large, or a Raspberry Pi). You choose in Brimvord which signals to follow. The boat always initiates the connection, over HTTPS, and nothing on board can be controlled through the plugin.

## Requirements

- Signal K Server on Node.js 22 or newer. Tested with Signal K Server 2.27.
- An invitation to Brimvord, and a boat there.

## Installation

1. Open the Signal K admin UI and go to **Apps & Plugins → Appstore**.
2. Find **signalk-brimvord** (category _Cloud_) and install it.
3. Restart Signal K.

## Pairing

1. Create a pairing code for the boat in the Brimvord portal. It looks like `ABCD-1234`, works once and is valid for 10 minutes.
2. In the Signal K admin UI, go to **Apps & Plugins → Plugin Config → Brimvord**.
3. Enable the plugin, enter the code and save.

The status changes to _Connected_ within a few seconds. The plugin exchanges the code for a device token and removes the code from the settings. The token is stored in the plugin's data directory, in a file only the Signal K user can read. It is never logged or shown.

About 20 seconds later the boat's signals appear in Brimvord, where you select the ones to follow. New selections take effect within 30 seconds.

## What is sent

**The catalog** is a list of every signal on your own boat: path, source, unit, description, display name, zones, the latest value and when it was measured. It lets you choose signals in Brimvord. It is sent at startup, when signals appear or their metadata changes, and otherwise once a day, in parts of up to 200 signals. Brimvord keeps only the latest value in the catalog. Note that the latest value is included for **all** signals, also the position.

**Selected signals** are sent all the time:

| Type                                                              | When it is sent                                                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Fast values (power, current, voltage, state of charge, speed …)   | Every 10, 20 or 60 seconds, as set in Brimvord                                                    |
| Slow values (tanks, temperatures, humidity, pressure)             | When they change more than a threshold, otherwise every 5 minutes                                 |
| Position                                                          | When the boat has moved 25 metres, and at least every 5 minutes while the GPS delivers a position |
| On/off values and states (shore power, switches, charging mode …) | At once when they change, otherwise every 5 minutes                                               |

A position includes speed, course and heading from the same moment, when they are available. Each value carries the time it was measured on board. A value is only sent when there is a new measurement, so a sensor that has gone silent stays silent in Brimvord too.

**Notifications** from Signal K (`notifications.*`, for example a low battery or an alarm from a zone) are sent at once when they are set, changed or removed: path, source, state, message, method and time. All active notifications are also sent when the plugin starts. This requires that Brimvord supports notifications, which the status of the plugin shows. Until then none are sent. To turn it off, clear **Send notifications from Signal K** in the plugin settings. The setting does not affect the catalog and the live preview, which have the latest value of every signal, notifications too.

**Live preview**: while you have a preview open in Brimvord, the latest value of all signals is sent every 5 seconds, until you close it or it expires.

**When pairing**, the plugin also sends its own version, the Signal K version and the platform (for example `venus-os-3.70`).

### What is not sent

- Data about other vessels, such as AIS targets.
- History for signals you have not selected.
- Signal K users, passwords, settings or logs.

## Without an internet connection

The plugin keeps collecting and sends everything when the connection returns. Current values go first, so that Brimvord is up to date while the stored data is sent.

- Data is kept in memory at first. If sending keeps failing, it is written to disk about every 10 minutes in compressed files, to spare the flash memory. Unsent data is also written when Signal K stops or restarts.
- If the power is cut during an outage, up to 10 minutes of data can be lost. Files already written are safe.
- Up to 7 days are kept, and at most 100 MB, plus 10 MB for notifications. Beyond that the oldest data is discarded, and Brimvord is told how much was lost and from when.

## Troubleshooting

The status is shown under **Apps & Plugins → Plugin Config** and on the dashboard in the Signal K admin UI.

| Status                                                                   | What to do                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Waiting for pairing code                                                 | Create a code in Brimvord and enter it in the plugin settings.                                                                                                                                                              |
| The pairing code must look like ABCD-1234                                | Check the code for typing errors.                                                                                                                                                                                           |
| The pairing code was not accepted                                        | The code is wrong, used or older than 10 minutes. Create a new one.                                                                                                                                                         |
| Connected – no signals selected in Brimvord                              | Select signals for the boat in the Brimvord portal.                                                                                                                                                                         |
| Could not send catalog – retrying at 14:05:09 UTC                        | Brimvord has not received the list of signals on board, so signals may be missing in the portal. The plugin tries again by itself at the time shown. If it goes on for more than an hour, turn on the debug log to see why. |
| Brimvord did not accept the whole catalog – trying again within 24 hours | Some signals may be missing in the portal. The reason is in the server log. Restart the plugin to try again at once.                                                                                                        |
| Connected – nothing sent yet                                             | The selected signals have not had a new value yet. Check that they are updated under **Data Browser**.                                                                                                                      |
| … Notifications: N sent in the last hour                                 | Notifications work. N is 0 when nothing has changed on board.                                                                                                                                                               |
| … Notifications: not supported by Brimvord yet                           | Nothing to do. Sending starts by itself when Brimvord supports it.                                                                                                                                                          |
| … Notifications: could not be sent, trying again                         | The notifications are kept and sent later. If it goes on for more than an hour, turn on the debug log to see why.                                                                                                           |
| … Notifications: turned off in the settings                              | Turn on **Send notifications from Signal K** to send them.                                                                                                                                                                  |
| Connected – last sent X s ago                                            | Everything works.                                                                                                                                                                                                           |
| No contact with Brimvord – storing locally (N measurements)              | Check the boat's internet connection. The data is sent when the connection returns.                                                                                                                                         |
| Token revoked – pair again                                               | The boat was disconnected in Brimvord. Create a new code and enter it. Collection stops until then, but unsent data is kept.                                                                                                |
| The boat is archived in Brimvord                                         | Restore the boat in Brimvord. Sending resumes within an hour, or at once if you restart the plugin. Collection stops until then, but unsent data is kept.                                                                   |
| Invalid API address                                                      | Clear **API address** under **Advanced**. Only `https://` addresses are accepted, except for localhost.                                                                                                                     |

For more detail, turn on **Enable debug log** for the plugin and look in **Server → Server Logs**. The log never contains the token, measured values or the text of notifications.

## Development

The contract between the plugin and the Brimvord API is defined as JSON Schema in [`contracts/v1`](contracts/v1), with endpoints, authentication, status codes and limits in [`contracts/v1/README.md`](contracts/v1/README.md). The build compiles the schemas into the plugin, which validates everything it sends and receives. The published package has no dependencies.

[`engine`](engine) calculates values from other values, and is meant to run both in Brimvord and on board. The plugin does not use it yet.

```bash
npm ci
npm test                           # build and unit tests
npm run test:deno                  # the engine in Deno, which must be installed
npm ci --prefix integration
npm run test:integration           # against a real Signal K server, takes about 2 minutes
node integration/measure.js 15     # CPU and memory use, 15 minutes
```

To release, update `version` in `package.json` and `CHANGELOG.md`, merge, and push a tag such as `v0.2.0`. GitHub Actions then stages the version on npm. It is not public until a maintainer approves it with two-factor authentication, under **Staged Packages** in the account menu on npmjs.com or with `npm stage approve <stage-id>`.

## License

[Apache-2.0](LICENSE)
