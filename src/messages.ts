// Every text shown in the Signal K admin UI.

const measurements = (count: number) => `${count} ${count === 1 ? 'measurement' : 'measurements'}`;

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
  nothingSent: 'Connected – nothing sent yet',
  lastSent: (seconds: number, stored: number) =>
    `Connected – last sent ${seconds} s ago` +
    (stored > 0 ? ` (${measurements(stored)} stored locally left to send)` : ''),
  noContact: (stored: number) =>
    `No contact with Brimvord – storing locally (${measurements(stored)})`,
};
