import type { Value } from './contract';
import { MAX_VALUE_BYTES, NAVIGATION_MAX_AGE_MS } from './constants';
import type { NavigationExtras } from './sampler';

/** The part of the Signal K plugin API this plugin uses. */
export interface SignalKApp {
  selfId: string;
  selfContext: string;
  config?: { version?: string };
  getSelfPath(path: string): unknown;
  getPath(path: string): unknown;
  getMetadata(path: string): unknown;
  getDataDirPath(): string;
  savePluginOptions(options: object, callback: (err: Error | null) => void): void;
  setPluginStatus(msg: string): void;
  setPluginError(msg: string): void;
  error(msg: string): void;
  debug(msg: string): void;
  subscriptionmanager: {
    subscribe(
      command: { context: string; subscribe: { path: string; policy: 'instant' }[] },
      unsubscribes: (() => void)[],
      onError: (err: unknown) => void,
      onDelta: (delta: Delta) => void,
    ): void;
  };
}

export interface Delta {
  context?: string;
  updates?: {
    $source?: string;
    timestamp?: string;
    values?: { path: string; value: unknown }[];
  }[];
}

/** Milliseconds since the epoch, or undefined for a missing or unusable timestamp. */
export function parseTimestamp(timestamp: unknown): number | undefined {
  if (typeof timestamp !== 'string' || !/([Zz]|[+-]\d{2}:\d{2})$/.test(timestamp)) return undefined;
  const ms = Date.parse(timestamp);
  // Years outside 0000-9999 cannot be written as RFC 3339.
  return ms >= 0 && ms < 253_402_300_800_000 ? ms : undefined;
}

/** Whether a value can be sent at all. Signal K uses null for "no value". */
export function isSendable(value: unknown): value is Value {
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value);
    case 'boolean':
      return true;
    case 'string':
      return value.length <= MAX_VALUE_BYTES;
    case 'object':
      return (
        value !== null &&
        !Array.isArray(value) &&
        Buffer.byteLength(JSON.stringify(value)) <= MAX_VALUE_BYTES
      );
    default:
      return false;
  }
}

/** Speed, course and heading, if they were measured at about the time `ts`. */
export function readNavigation(app: SignalKApp, ts: number): NavigationExtras {
  const read = (path: string): number | undefined => {
    const node = app.getSelfPath(path) as { value?: unknown; timestamp?: unknown } | undefined;
    const at = parseTimestamp(node?.timestamp);
    if (at === undefined || Math.abs(at - ts) > NAVIGATION_MAX_AGE_MS) return undefined;
    return typeof node?.value === 'number' && Number.isFinite(node.value) ? node.value : undefined;
  };
  const extras: NavigationExtras = {};
  const sog = read('navigation.speedOverGround');
  if (sog !== undefined && sog >= 0) extras.sog = sog;
  const cog = read('navigation.courseOverGroundTrue');
  if (cog !== undefined) extras.cog = normalizeAngle(cog);
  const heading = read('navigation.headingTrue');
  if (heading !== undefined) extras.heading = normalizeAngle(heading);
  return extras;
}

function normalizeAngle(radians: number): number {
  const turn = 2 * Math.PI;
  const angle = ((radians % turn) + turn) % turn;
  return angle < turn ? angle : 0;
}
