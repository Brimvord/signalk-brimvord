import { CATALOG_CHUNK, CATALOG_FULL_MS, MAX_BODY_BYTES } from './constants';
import type { CatalogSignal, Zone } from './contract';
import { type SignalKApp, isSendable, parseTimestamp } from './signalk';
import * as validate from './validators';

interface Meta {
  units?: unknown;
  description?: unknown;
  displayName?: unknown;
  zones?: unknown;
}

interface Node {
  value?: unknown;
  $source?: unknown;
  timestamp?: unknown;
  meta?: Meta;
  values?: Record<string, { value?: unknown; timestamp?: unknown }>;
  [child: string]: unknown;
}

const NOT_CHILDREN = new Set([
  'value',
  'values',
  'meta',
  '$source',
  'timestamp',
  'pgn',
  'sentence',
]);
const MAX_DEPTH = 20;

const keyOf = (signal: CatalogSignal) => `${signal.path}\n${signal.source}`;

const describe = (signal: CatalogSignal) =>
  JSON.stringify([signal.units, signal.description, signal.displayName, signal.zones]);

/** Finds the signals on board and keeps track of what the server knows about them. */
export class Catalog {
  /** Metadata of each signal as last sent to the server. */
  private sent = new Map<string, string>();
  private units = new Map<string, string | undefined>();
  /** Metadata from the Signal K schema. Looking it up is slow and it never changes. */
  private readonly schemaMeta = new Map<string, Meta>();
  /** The server refused some of the signals. They are not sent again before the next full update. */
  refused = false;
  private fullAt = -Infinity;
  private previewed = new Map<string, string | undefined>();
  private chunkSize = CATALOG_CHUNK;

  constructor(private readonly app: SignalKApp) {}

  unitsOf(path: string, source: string): string | undefined {
    const units = this.units.get(`${path}\n${source}`) ?? this.readSchemaMeta(path).units;
    return typeof units === 'string' ? units : undefined;
  }

  /** Every signal of the own vessel, never of other vessels. */
  scan(): CatalogSignal[] {
    const vessels = this.app.getPath('vessels') as Record<string, Node> | undefined;
    const self = vessels?.[this.app.selfId];
    const signals: CatalogSignal[] = [];
    if (self) this.walk(self, '', 0, signals);
    this.units = new Map(signals.map((signal) => [keyOf(signal), signal.units]));
    return signals;
  }

  /** Signals the server has not seen, or everything when a full update is due. */
  pending(signals: CatalogSignal[], now: number): CatalogSignal[] {
    if (now - this.fullAt >= CATALOG_FULL_MS) {
      this.fullAt = now;
      this.sent.clear();
      this.refused = false;
    }
    return signals.filter((signal) => this.sent.get(keyOf(signal)) !== describe(signal));
  }

  markSent(signals: CatalogSignal[]): void {
    for (const signal of signals) this.sent.set(keyOf(signal), describe(signal));
  }

  /** Signals measured since the last preview update. */
  previewUpdates(signals: CatalogSignal[]): CatalogSignal[] {
    return signals.filter((signal) => {
      const key = keyOf(signal);
      return !this.previewed.has(key) || this.previewed.get(key) !== signal.ts;
    });
  }

  markPreviewed(signals: CatalogSignal[]): void {
    for (const signal of signals) this.previewed.set(keyOf(signal), signal.ts);
  }

  endPreview(): void {
    this.previewed.clear();
  }

  /** The next request: as many signals as fit. */
  chunk(signals: CatalogSignal[]): CatalogSignal[] {
    let bytes = 0;
    let count = 0;
    while (count < signals.length && count < this.chunkSize) {
      bytes += Buffer.byteLength(JSON.stringify(signals[count])) + 1;
      if (bytes > MAX_BODY_BYTES && count > 0) break;
      count++;
    }
    return signals.slice(0, count);
  }

  /** The server found a request too large. Returns false if it cannot be smaller. */
  shrink(size: number): boolean {
    if (size < 2) return false;
    this.chunkSize = Math.floor(size / 2);
    return true;
  }

  private walk(node: Node, path: string, depth: number, out: CatalogSignal[]): void {
    if (path && node.$source !== undefined && 'value' in node) this.addSignals(node, path, out);
    if (depth >= MAX_DEPTH) return;
    for (const [name, child] of Object.entries(node)) {
      if (typeof child !== 'object' || child === null || NOT_CHILDREN.has(name)) continue;
      this.walk(child as Node, path ? `${path}.${name}` : name, depth + 1, out);
    }
  }

  private addSignals(node: Node, path: string, out: CatalogSignal[]): void {
    const metadata = toMetadata({ ...this.readSchemaMeta(path), ...node.meta });
    const add = (source: string, value: unknown, timestamp: unknown) => {
      const signal: CatalogSignal = { path, source, ...metadata };
      if (isSendable(value)) signal.value = value;
      const ts = parseTimestamp(timestamp);
      if (ts !== undefined) signal.ts = new Date(ts).toISOString();
      if (validate.catalogSignal(signal)) out.push(signal);
    };
    const main = String(node.$source);
    add(main, node.value, node.timestamp);
    for (const [source, other] of Object.entries(node.values ?? {})) {
      if (source !== main) add(source, other.value, other.timestamp);
    }
  }

  private readSchemaMeta(path: string): Meta {
    let meta = this.schemaMeta.get(path);
    if (!meta) {
      meta = (this.app.getMetadata(`vessels.self.${path}`) as Meta | undefined) ?? {};
      this.schemaMeta.set(path, meta);
    }
    return meta;
  }
}

function toMetadata(meta: Meta): Partial<CatalogSignal> {
  const result: Partial<CatalogSignal> = {};
  const text = (value: unknown, max: number) =>
    typeof value === 'string' && value ? value.slice(0, max) : undefined;
  const units = text(meta.units, 32);
  if (units) result.units = units;
  const description = text(meta.description, 1024);
  if (description) result.description = description;
  const displayName = text(meta.displayName, 256);
  if (displayName) result.displayName = displayName;
  if (Array.isArray(meta.zones) && meta.zones.length > 0) {
    result.zones = meta.zones.slice(0, 32).flatMap(toZone);
  }
  return result;
}

const ZONE_STATES = new Set(['nominal', 'normal', 'alert', 'warn', 'alarm', 'emergency']);

function toZone(input: Record<string, unknown> | null): Zone[] {
  if (typeof input?.state !== 'string' || !ZONE_STATES.has(input.state)) return [];
  const zone: Zone = { state: input.state };
  if (Number.isFinite(input.lower)) zone.lower = input.lower as number;
  if (Number.isFinite(input.upper)) zone.upper = input.upper as number;
  if (typeof input.message === 'string') zone.message = input.message.slice(0, 1024);
  return [zone];
}
