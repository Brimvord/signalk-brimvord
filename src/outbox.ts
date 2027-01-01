import type { Result } from './api';
import { Backoff } from './backoff';
import type { Batch, BatchContent, DataBuffer, Item } from './buffer';
import { MAX_BATCH_ITEMS, SPILL_MS } from './constants';

export interface OutboxOptions<I extends Item, C extends BatchContent, R> {
  /** What a batch is called in the log. */
  name: string;
  buffer: DataBuffer<I, C>;
  post: (request: object) => Promise<Result<R>>;
  /** Returns false when the result must not be acted on. */
  accept: (result: Result<unknown>) => boolean;
  onDelivered: (response: R, batch: Batch<C>) => void;
  monotonic: () => number;
  random: () => number;
  logError: (msg: string) => void;
  debug: (msg: string) => void;
}

/** Sends one kind of data from its buffer, one batch at a time, with retries. */
export class Outbox<
  I extends Item,
  C extends BatchContent,
  R extends { rejected: { reason: string }[] },
> {
  /** Send new items now, instead of only what is waiting for a retry or stored on disk. */
  flush = false;
  /** The last failure was a missing connection, not an answer from the server. */
  private offline = false;
  private sending = false;
  private lastSpillAt = 0;
  private readonly backoff: Backoff;

  constructor(private readonly options: OutboxOptions<I, C, R>) {
    this.backoff = new Backoff(options.random);
  }

  get failing(): boolean {
    return this.backoff.failures > 0;
  }

  start(now: number): void {
    this.lastSpillAt = now;
  }

  /** The connection is back. Returns true if that was what stopped the sending. */
  reconnected(): boolean {
    if (!this.offline) return false;
    this.backoff.reset();
    this.offline = false;
    return true;
  }

  async send(): Promise<void> {
    if (this.sending || !this.backoff.ready(this.options.monotonic())) return;
    this.sending = true;
    try {
      await this.sendNext();
    } finally {
      this.sending = false;
    }
  }

  /** While sending fails, moves data to disk in large and infrequent pieces. */
  spillIfDue(now: number): void {
    if (!this.failing || this.sending) return;
    const due = this.options.buffer.queued >= MAX_BATCH_ITEMS || now - this.lastSpillAt >= SPILL_MS;
    if (!due) return;
    this.lastSpillAt = now;
    this.saveUnsent();
  }

  /** Writes unsent data to disk. Synchronous, so it can run while the process exits. */
  saveUnsent(): void {
    if (this.options.buffer.inMemory > 0) this.options.buffer.spill();
  }

  private async sendNext(): Promise<void> {
    const { name, buffer, post, accept, onDelivered, monotonic, logError, debug } = this.options;
    const batch = await buffer.next(this.flush);
    // After a retry or a full batch there may be more to send right away.
    this.flush &&= buffer.queued > 0;
    if (!batch) return;
    const { segment: _segment, ...content } = batch;
    const result = await post({ v: 1, ...content });
    if (!accept(result)) return;
    const now = monotonic();
    switch (result.kind) {
      case 'ok': {
        buffer.delivered();
        this.backoff.reset();
        this.offline = false;
        const rejected = result.data.rejected.length;
        if (rejected > 0) logError(`Brimvord rejected ${rejected} items in a batch`);
        onDelivered(result.data, batch);
        break;
      }
      case 'too-large':
        buffer.split();
        break;
      case 'retry':
        if (!this.failing) this.lastSpillAt = now;
        this.backoff.fail(now, result.retryAfterMs);
        this.offline = result.network;
        debug(`Sending failed: ${result.reason}`);
        break;
      default:
        buffer.discard();
        logError(`${name} dropped: ${'reason' in result ? result.reason : result.kind}`);
    }
  }
}
