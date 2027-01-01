// Every text shown in the Signal K admin UI.

const measurements = (count: number) => `${count} ${count === 1 ? 'measurement' : 'measurements'}`;

/** With the time zone, since the clock on board is often set to UTC. */
const timeOfDay = (time: Date) =>
  time.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  });

export const messages = {
  waitingForCode: 'Waiting for pairing code',
  pairing: 'Pairing with Brimvord…',
  pairingNoContact: 'No contact with Brimvord – trying to pair again shortly',
  codeFormat: 'The pairing code must look like ABCD-1234',
  codeRejected:
    'The pairing code was not accepted (wrong, used or expired) – create a new code in Brimvord',
  revoked: 'Token revoked – pair again',
  archived: 'The boat is archived in Brimvord',
  invalidUrl: 'Invalid API address – it must start with https://',
  connecting: 'Connecting to Brimvord…',
  noSignals: 'Connected – no signals selected in Brimvord',
  catalogFailed: (nextAttempt: Date | undefined) =>
    `Could not send catalog – retrying ${nextAttempt ? `at ${timeOfDay(nextAttempt)}` : 'now'}`,
  catalogRefused: 'Brimvord did not accept the whole catalog – trying again within 24 hours',
  nothingSent: 'Connected – nothing sent yet',
  lastSent: (seconds: number, stored: number) =>
    `Connected – last sent ${seconds} s ago` +
    (stored > 0 ? ` (${measurements(stored)} stored locally left to send)` : ''),
  notifications: {
    sent: (count: number) => `Notifications: ${count} sent in the last hour`,
    failed: 'Notifications: could not be sent, trying again',
    unsupported: 'Notifications: not supported by Brimvord yet',
    off: 'Notifications: turned off in the settings',
  },
  noContact: (stored: number) =>
    `No contact with Brimvord – storing locally (${measurements(stored)})`,
};
