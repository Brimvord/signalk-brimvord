import fs from 'node:fs';
import path from 'node:path';
import { Agent, type Settings } from './agent';
import { DEFAULT_API_URL, PLUGIN_ID } from './constants';
import type { SignalKApp } from './signalk';

const { version, description } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
) as { version: string; description: string };

const VENUS_VERSION_FILE = '/opt/victronenergy/version';

function readPlatform(): string {
  try {
    const venus = fs.readFileSync(VENUS_VERSION_FILE, 'utf8').split('\n')[0].trim();
    if (venus) return `venus-os-${venus.replace(/^v/, '')}`.slice(0, 128);
  } catch {
    // Not Venus OS.
  }
  return `${process.platform}-${process.arch}`;
}

const EXIT_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

function createPlugin(app: SignalKApp) {
  let agent: Agent | undefined;

  // Signal K does not stop plugins when it shuts down, so save unsent data here.
  const onExit = () => agent?.saveUnsent();
  const onSignal = (signal: NodeJS.Signals) => {
    onExit();
    // Listening to a signal turns off its default effect. Bring it back unless
    // someone else handles the signal too.
    process.off(signal, onSignal);
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };

  return {
    id: PLUGIN_ID,
    name: 'Brimvord',
    description,

    start(settings: Settings): void {
      agent = new Agent(app, settings ?? {}, { version, platform: readPlatform() });
      process.on('exit', onExit);
      for (const signal of EXIT_SIGNALS) process.on(signal, onSignal);
      agent.start();
    },

    stop(): void {
      process.off('exit', onExit);
      for (const signal of EXIT_SIGNALS) process.off(signal, onSignal);
      agent?.stop();
      agent = undefined;
    },

    schema: () => ({
      type: 'object',
      description:
        `Send interval: ${agent?.intervalS ? `${agent.intervalS} seconds` : 'not known yet'}. ` +
        'The interval and the signals to send are set in Brimvord, not here.',
      properties: {
        pairingCode: {
          type: 'string',
          title: 'Pairing code',
          description:
            'Create a code in the Brimvord portal and enter it here within 10 minutes, for example ABCD-1234. It is removed when it has been used.',
        },
        sendNotifications: {
          type: 'boolean',
          title: 'Send notifications from Signal K',
          description:
            'Shows notifications and alarms from Signal K in Brimvord too, when Brimvord supports it.',
          default: true,
        },
        advanced: {
          type: 'object',
          title: 'Advanced',
          properties: {
            apiUrl: {
              type: 'string',
              title: 'API address',
              description: `Leave empty to use the default, ${DEFAULT_API_URL}. Must be https, except for localhost.`,
            },
          },
        },
      },
    }),
  };
}

export = createPlugin;
