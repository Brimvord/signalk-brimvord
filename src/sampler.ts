import {
  EVENTS_PER_MINUTE,
  HEARTBEAT_MS,
  POSITION_DISTANCE_M,
  POSITION_STALE_MS,
} from './constants';
import type { ConfigSignal, Position, Value } from './contract';
import type { IngestItem } from './buffer';

export type Kind = 'position' | 'event' | 'slow' | 'fast';

export const POSITION_PATH = 'navigation.position';

const MINUTE_MS = 60_000;
const EARTH_RADIUS_M = 6_371_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T/;
const SLOW_PATH = /^tanks\.|(temperature|humidity|pressure)$/i;
const SWITCH_STATE = /^electrical\.switches\..+\.state$/;

/** Minimum change before a slow value is sent again, when the server gives none. */
export function defaultDeadband(path: string, units: string | undefined): number {
  if (units === 'K' || /temperature$/i.test(path)) return 0.5;
  if (units === 'ratio' || /(currentLevel|humidity)$/i.test(path)) return 0.01;
  if (units === 'm3' || /(currentVolume)$/.test(path)) return 0.005;
  if (units === 'Pa' || /pressure$/i.test(path)) return 100;
  return 0;
}

/** Decides how a signal is sent, from its path, unit and the type of its value. */
export function classify(
  path: string,
  value: Value,
  units: string | undefined,
  deadband: number | undefined,
): Kind {
  if (path === POSITION_PATH) return 'position';
  if (path.startsWith('notifications.')) return 'event';
  if (typeof value === 'boolean') return 'event';
  // Clocks are strings that change all the time, not events.
  if (typeof value === 'string') return ISO_DATE.test(value) ? 'fast' : 'event';
  if (typeof value === 'number') {
    if (SWITCH_STATE.test(path)) return 'event';
    if (deadband !== undefined || units === 'K' || SLOW_PATH.test(path)) return 'slow';
  }
  return 'fast';
}

/** Distance in metres. Accurate enough for the short distances compared here. */
export function distance(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (((b.lon - a.lon + 540) % 360) - 180) * rad;
  return EARTH_RADIUS_M * Math.hypot(dLat, dLon * Math.cos(((a.lat + b.lat) / 2) * rad));
}

interface Sample {
  ts: number;
  value: Value;
}

interface Signal {
  config: ConfigSignal;
  kind?: Kind;
  units?: string;
  latest?: Sample;
  latestAt: number;
  sent?: Sample;
  sentAt: number;
  slot: number;
  /** Changes sent at once since `windowAt`, to limit a value that flutters. */
  changes: number;
  windowAt: number;
}

interface Fix {
  ts: number;
  lat: number;
  lon: number;
}

export type NavigationExtras = Pick<Position, 'sog' | 'cog' | 'heading'>;

export interface SamplerOptions {
  /** Unit from Signal K metadata, if known. */
  units: (path: string, source: string) => string | undefined;
  /** Speed, course and heading measured at about the time of a position. */
  navigation: (ts: number) => NavigationExtras;
  emit: (item: IngestItem) => void;
  /** Spreads boats over the interval, in the range 0 to 1. */
  phase: number;
}

const keyOf = (path: string, source: string) => `${path}\n${source}`;

/**
 * Turns the stream of values from Signal K into the items to send. `now` is
 * always a monotonic time in milliseconds, `ts` when a value was measured.
 */
export class Sampler {
  private signals = new Map<string, Signal>();
  private intervalMs = MINUTE_MS;
  private sentFix?: Fix;
  private sentFixAt = 0;

  constructor(private readonly options: SamplerOptions) {}

  configure(signals: ConfigSignal[], intervalS: number): void {
    this.intervalMs = intervalS * 1000;
    const next = new Map<string, Signal>();
    for (const config of signals) {
      if (config.level === 'off') continue;
      const key = keyOf(config.path, config.source);
      const known = this.signals.get(key);
      next.set(
        key,
        known
          ? { ...known, config, kind: undefined }
          : { config, latestAt: 0, sentAt: 0, slot: -1, changes: 0, windowAt: 0 },
      );
    }
    this.signals = next;
  }

  get paths(): string[] {
    return [...new Set([...this.signals.values()].map((signal) => signal.config.path))];
  }

  /** Metadata has changed, so units may be known now. */
  reclassify(): void {
    for (const signal of this.signals.values()) signal.kind = undefined;
  }

  update(path: string, source: string, ts: number, value: Value, now: number): void {
    const signal = this.signals.get(keyOf(path, source));
    if (!signal) return;
    signal.latest = { ts, value };
    signal.latestAt = now;
    if (this.kindOf(signal, value) !== 'event') return;
    if (signal.sent && same(signal.sent.value, value)) return;
    if (now - signal.windowAt >= MINUTE_MS) {
      signal.windowAt = now;
      signal.changes = 0;
    }
    if (signal.changes >= EVENTS_PER_MINUTE) return;
    signal.changes++;
    this.send(signal, now);
  }

  /** Emits everything that is due. Call about once a second. */
  collect(now: number): void {
    for (const signal of this.signals.values()) {
      const { latest, sent, config } = signal;
      if (!latest) continue;
      const kind = this.kindOf(signal, latest.value);
      if (kind === 'position') continue;
      const overrideMs = config.interval_s ? config.interval_s * 1000 : undefined;
      const everyMs = kind === 'fast' ? (overrideMs ?? this.intervalMs) : this.intervalMs;
      const slot = this.slot(now, everyMs);
      if (slot === signal.slot) continue;
      signal.slot = slot;
      // Without a new measurement there is nothing new to send.
      if (sent && latest.ts === sent.ts) continue;
      const due =
        kind === 'fast' ||
        !sent ||
        now - signal.sentAt >= (overrideMs ?? HEARTBEAT_MS) ||
        this.hasChanged(signal, sent.value, latest.value, kind);
      if (due) this.send(signal, now);
    }
    this.collectPosition(now);
  }

  /** Number of the current interval, shifted so that boats do not send in step. */
  slot(now: number, everyMs: number): number {
    return Math.floor(now / everyMs + this.options.phase);
  }

  private hasChanged(signal: Signal, from: Value, to: Value, kind: Kind): boolean {
    if (kind === 'event' || typeof from !== 'number' || typeof to !== 'number') {
      return !same(from, to);
    }
    const deadband = signal.config.deadband ?? defaultDeadband(signal.config.path, signal.units);
    // The margin keeps rounding from hiding a change of exactly the deadband.
    return from !== to && Math.abs(to - from) >= deadband * (1 - 1e-9);
  }

  private send(signal: Signal, now: number): void {
    const latest = signal.latest as Sample;
    signal.sent = latest;
    signal.sentAt = now;
    const { path, source } = signal.config;
    const ts = new Date(latest.ts).toISOString();
    this.options.emit({ kind: 'measurement', data: { path, source, ts, value: latest.value } });
  }

  private collectPosition(now: number): void {
    // Positions carry no source, so only one source at a time may contribute.
    let signal: Signal | undefined;
    for (const candidate of this.signals.values()) {
      if (candidate.config.path !== POSITION_PATH || !candidate.latest) continue;
      if (now - candidate.latestAt < POSITION_STALE_MS) {
        signal = candidate;
        break;
      }
      signal ??= candidate;
    }
    if (!signal?.latest) return;
    const fix = toFix(signal.latest);
    if (!fix) return;
    const { config } = signal;
    const heartbeatMs = Math.min((config.interval_s ?? Infinity) * 1000, HEARTBEAT_MS);
    if (this.sentFix) {
      if (fix.ts === this.sentFix.ts) return;
      const moved = distance(this.sentFix, fix) >= (config.deadband ?? POSITION_DISTANCE_M);
      if (!moved && now - this.sentFixAt < heartbeatMs) return;
    }
    this.sentFix = fix;
    this.sentFixAt = now;
    const ts = new Date(fix.ts).toISOString();
    const extras = this.options.navigation(fix.ts);
    this.options.emit({
      kind: 'position',
      data: { ts, lat: fix.lat, lon: fix.lon, ...extras },
    });
  }

  private kindOf(signal: Signal, value: Value): Kind {
    if (!signal.kind) {
      const { path, source, deadband } = signal.config;
      signal.units = this.options.units(path, source);
      signal.kind = classify(path, value, signal.units, deadband);
    }
    return signal.kind;
  }
}

function same(a: Value, b: Value): boolean {
  if (a === b) return true;
  return typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b);
}

function toFix({ ts, value }: Sample): Fix | null {
  const { latitude, longitude } = value as { latitude?: unknown; longitude?: unknown };
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return null;
  return { ts, lat: latitude, lon: longitude };
}
