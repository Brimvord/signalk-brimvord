import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzipSync } from 'node:zlib';
import {
  BUFFER_MAX_AGE_MS,
  BUFFER_MAX_BYTES,
  BUFFER_MAX_MEMORY_ITEMS,
  MAX_BATCH_ITEMS,
  MAX_BODY_BYTES,
  NOTIFICATION_BUFFER_MAX_BYTES,
} from './constants';
import type { Dropped, Measurement, Notification, Position } from './contract';
import { type Storage, writeFileAtomic } from './storage';

const gunzipAsync = promisify(gunzip);

export type IngestItem =
  { kind: 'measurement'; data: Measurement } | { kind: 'position'; data: Position };
export type NotificationItem = { kind: 'notification'; data: Notification };
export type Item = IngestItem | NotificationItem;

/** The lists of items in a batch. */
export type IngestContent = { measurements: Measurement[]; positions: Position[] };
export type NotificationContent = { notifications: Notification[] };
export type BatchContent = IngestContent | NotificationContent;

/** Exactly what is stored in a segment file. `sent_at` is set on the first attempt. */
type StoredBatch<C> = C & { batch_id: string; sent_at?: string; dropped?: Dropped };

export type Batch<C> = StoredBatch<C> & {
  /** The file the batch came from, if it was read from disk. */
  segment?: Segment;
};

/** What differs between the kinds of data that are buffered. Each has its own buffer. */
export interface BufferFormat<I extends Item, C extends BatchContent> {
  /** Name of the directory with the segments. */
  dir: string;
  /** Where losses that are not reported yet are saved. */
  droppedKey: 'dropped' | 'droppedNotifications';
  maxBytes: number;
  /** Count the age from when a segment is written, for items that can be old when they are added. */
  ageFromWrite: boolean;
  toContent(items: I[]): C;
  toItems(content: C): I[];
}

export const ingestFormat: BufferFormat<IngestItem, IngestContent> = {
  dir: 'buffer',
  droppedKey: 'dropped',
  maxBytes: BUFFER_MAX_BYTES,
  ageFromWrite: false,
  toContent(items) {
    const content: IngestContent = { measurements: [], positions: [] };
    for (const item of items) {
      if (item.kind === 'measurement') content.measurements.push(item.data);
      else content.positions.push(item.data);
    }
    return content;
  },
  toItems: (content) => [
    ...content.measurements.map((data): IngestItem => ({ kind: 'measurement', data })),
    ...content.positions.map((data): IngestItem => ({ kind: 'position', data })),
  ],
};

export const notificationFormat: BufferFormat<NotificationItem, NotificationContent> = {
  dir: 'buffer-notifications',
  droppedKey: 'droppedNotifications',
  maxBytes: NOTIFICATION_BUFFER_MAX_BYTES,
  ageFromWrite: true,
  toContent: (items) => ({ notifications: items.map((item) => item.data) }),
  toItems: (content) => content.notifications.map((data) => ({ kind: 'notification', data })),
};

/** A batch on disk. Everything needed to enforce the limits is in the file name. */
interface Segment {
  file: string;
  seq: number;
  first: number;
  last: number;
  count: number;
  /** A `dropped` report that is stored inside the segment. */
  dropped?: Dropped;
  bytes: number;
}

const SEGMENT_NAME = /^(\d+)_(\d+)_(\d+)_(\d+)_(\d+)_(\d+)\.json\.gz$/;

export interface BufferOptions<I extends Item, C extends BatchContent> {
  format: BufferFormat<I, C>;
  storage: Storage;
  now: () => number;
  logError: (msg: string) => void;
  /** Segments were dropped because of their age or the space they take. */
  onEvicted?: () => void;
  maxAgeMs?: number;
  maxBytes?: number;
  maxMemoryItems?: number;
}

/**
 * Unsent items. They live in memory and are written to disk only by `spill`,
 * as compressed segments of one batch each.
 */
export class DataBuffer<I extends Item, C extends BatchContent> {
  private queue: I[] = [];
  /** The batch being sent or waiting for a retry. Its id and content never change. */
  private held: Batch<C> | null = null;
  private segments: Segment[] = [];
  private nextSeq = 1;
  /** Losses not yet attached to a batch. */
  private dropped: Dropped | undefined;
  private readonly dir: string;
  private readonly maxAgeMs: number;
  private readonly maxBytes: number;
  private readonly maxMemoryItems: number;

  constructor(private readonly options: BufferOptions<I, C>) {
    this.dir = options.storage.makeDir(options.format.dir);
    this.maxAgeMs = options.maxAgeMs ?? BUFFER_MAX_AGE_MS;
    this.maxBytes = options.maxBytes ?? options.format.maxBytes;
    this.maxMemoryItems = options.maxMemoryItems ?? BUFFER_MAX_MEMORY_ITEMS;
    this.dropped = options.storage.get(options.format.droppedKey);
    this.load();
    this.enforceLimits();
  }

  add(item: I): void {
    this.queue.push(item);
    if (this.queue.length > this.maxMemoryItems) {
      // Drop a tenth at a time instead of one item per new item.
      const lost = this.queue.splice(0, Math.ceil(this.maxMemoryItems / 10));
      this.recordLoss(lost.length, oldest(lost));
    }
  }

  get queued(): number {
    return this.queue.length;
  }

  /** Items that would be lost if the process stopped now. */
  get inMemory(): number {
    return (
      this.queue.length +
      (this.held && !this.held.segment ? this.options.format.toItems(this.held).length : 0)
    );
  }

  get stored(): number {
    return this.segments.reduce((sum, segment) => sum + segment.count, 0);
  }

  get total(): number {
    return this.inMemory + this.stored;
  }

  /**
   * The next batch to send: the one waiting for a retry, else new items when
   * `flush` is set, else the oldest segment on disk. New items go before stored
   * ones so that the latest values stay current while a backlog is sent.
   */
  async next(flush: boolean): Promise<Batch<C> | null> {
    this.enforceLimits();
    if (!this.held && flush) this.held = this.takeFromQueue();
    while (!this.held && this.segments.length > 0) this.held = await this.read(this.segments[0]);
    const batch = this.held;
    if (batch) {
      if (!batch.sent_at && !batch.dropped && this.dropped) {
        batch.dropped = this.dropped;
        this.dropped = undefined;
      }
      batch.sent_at ??= new Date(this.options.now()).toISOString();
    }
    return batch;
  }

  /** The held batch was stored by the server. */
  delivered(): void {
    const batch = this.release();
    if (batch?.segment) this.removeSegment(batch.segment);
    if (batch?.dropped) this.saveDropped();
  }

  /** The held batch was refused and must not be sent again. */
  discard(): void {
    const batch = this.release();
    if (!batch) return;
    if (batch.segment) this.removeSegment(batch.segment);
    const items = this.options.format.toItems(batch);
    this.mergeDropped(batch.dropped);
    this.recordLoss(items.length, oldest(items));
  }

  /** The held batch was too large: puts it back as two smaller ones. */
  split(): void {
    const batch = this.held;
    if (!batch) return;
    if (this.options.format.toItems(batch).length < 2) return this.discard();
    this.release();
    this.mergeDropped(batch.dropped);
    const items = this.options.format.toItems(batch);
    const middle = Math.ceil(items.length / 2);
    const halves = [items.slice(0, middle), items.slice(middle)];
    // The halves go to disk because only one batch at a time is held in memory.
    if (halves.every((half) => this.write(this.toBatch(half)))) {
      if (batch.segment) this.removeSegment(batch.segment);
    } else if (!batch.segment) {
      this.recordLoss(items.length, oldest(items));
    }
    this.saveDropped();
  }

  /** Writes everything that is only in memory to disk. Synchronous, for use at exit. */
  spill(): void {
    if (this.held && !this.held.segment && this.write(this.held)) this.held = null;
    while (this.queue.length > 0) {
      const batch = this.takeFromQueue();
      if (batch && !this.write(batch)) {
        this.queue = [...this.options.format.toItems(batch), ...this.queue];
        break;
      }
    }
    this.enforceLimits();
    this.saveDropped();
  }

  private toBatch(items: I[]): Batch<C> {
    return { batch_id: randomUUID(), ...this.options.format.toContent(items) } as Batch<C>;
  }

  private release(): Batch<C> | null {
    const batch = this.held;
    this.held = null;
    return batch;
  }

  private takeFromQueue(): Batch<C> | null {
    if (this.queue.length === 0) return null;
    let bytes = 0;
    let count = 0;
    while (count < this.queue.length && count < MAX_BATCH_ITEMS) {
      bytes += Buffer.byteLength(JSON.stringify(this.queue[count].data)) + 1;
      if (bytes > MAX_BODY_BYTES && count > 0) break;
      count++;
    }
    return this.toBatch(this.queue.splice(0, count));
  }

  private load(): void {
    for (const name of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, name);
      if (name.endsWith('.tmp')) {
        fs.rmSync(file, { force: true });
        continue;
      }
      const match = SEGMENT_NAME.exec(name);
      if (!match) continue;
      const [seq, first, last, count, droppedCount, droppedSince] = match.slice(1).map(Number);
      this.segments.push({
        file,
        seq,
        first,
        last,
        count,
        dropped: droppedCount
          ? { count: droppedCount, since: new Date(droppedSince).toISOString() }
          : undefined,
        bytes: fs.statSync(file).size,
      });
      this.nextSeq = Math.max(this.nextSeq, seq + 1);
    }
    this.segments.sort((a, b) => a.seq - b.seq);
  }

  private async read(segment: Segment): Promise<Batch<C> | null> {
    try {
      const data = await gunzipAsync(await fs.promises.readFile(segment.file));
      const batch = JSON.parse(data.toString('utf8')) as StoredBatch<C>;
      // Throws if it is not a batch.
      this.options.format.toItems(batch);
      return Object.assign(batch, { segment });
    } catch (err) {
      this.options.logError(`Dropped an unreadable buffer file: ${(err as Error).name}`);
      this.evict(segment);
      this.saveDropped();
      return null;
    }
  }

  private write(batch: Batch<C>): boolean {
    const { segment: _segment, ...stored } = batch;
    const times = this.options.format
      .toItems(batch)
      .map((item) => Math.max(0, Date.parse(item.data.ts)));
    const first = times.reduce((a, b) => Math.min(a, b), Infinity);
    const last = this.options.format.ageFromWrite
      ? this.options.now()
      : times.reduce((a, b) => Math.max(a, b), 0);
    const dropped = batch.dropped;
    const seq = this.nextSeq++;
    const name = [
      String(seq).padStart(10, '0'),
      first,
      last,
      times.length,
      dropped?.count ?? 0,
      dropped ? Date.parse(dropped.since) : 0,
    ].join('_');
    const file = path.join(this.dir, `${name}.json.gz`);
    try {
      const data = gzipSync(JSON.stringify(stored));
      writeFileAtomic(file, data);
      const bytes = data.length;
      this.segments.push({ file, seq, first, last, count: times.length, dropped, bytes });
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      this.options.logError(`Could not write to the buffer: ${code}`);
      return false;
    }
  }

  /** Drops the oldest segments when they are too old or take too much space. */
  private enforceLimits(): void {
    const cutoff = this.options.now() - this.maxAgeMs;
    const expired = this.segments.filter((segment) => segment.last < cutoff);
    for (const segment of expired) this.evict(segment);
    let bytes = this.segments.reduce((sum, segment) => sum + segment.bytes, 0);
    let evicted = expired.length > 0;
    while (bytes > this.maxBytes) {
      bytes -= this.segments[0].bytes;
      this.evict(this.segments[0]);
      evicted = true;
    }
    if (evicted) {
      this.saveDropped();
      this.options.onEvicted?.();
    }
  }

  private evict(segment: Segment): void {
    this.removeSegment(segment);
    if (this.held?.segment === segment) {
      // A report attached to the held batch has not reached the server either.
      const attached = segment.dropped ? undefined : this.held.dropped;
      this.held = null;
      this.mergeDropped(attached);
    }
    this.mergeDropped(segment.dropped);
    this.mergeDropped({ count: segment.count, since: new Date(segment.first).toISOString() });
  }

  private removeSegment(segment: Segment): void {
    this.segments = this.segments.filter((other) => other !== segment);
    fs.rmSync(segment.file, { force: true });
  }

  private recordLoss(count: number, since: string): void {
    this.mergeDropped({ count, since });
    this.saveDropped();
  }

  private mergeDropped(loss: Dropped | undefined): void {
    this.dropped = merge(this.dropped, loss);
  }

  /** Persists every unreported loss that is not already stored inside a segment. */
  private saveDropped(): void {
    const attached = this.held?.segment?.dropped ? undefined : this.held?.dropped;
    this.options.storage.set({
      [this.options.format.droppedKey]: merge(this.dropped, attached),
    });
  }
}

function merge(a: Dropped | undefined, b: Dropped | undefined): Dropped | undefined {
  if (!a || !b) return a ?? b;
  const since = Date.parse(a.since) <= Date.parse(b.since) ? a.since : b.since;
  return { count: a.count + b.count, since };
}

function oldest(items: Item[]): string {
  return items.reduce(
    (min, item) => (Date.parse(item.data.ts) < Date.parse(min) ? item.data.ts : min),
    items[0].data.ts,
  );
}
