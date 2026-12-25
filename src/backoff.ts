import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, RETRY_AFTER_MAX_MS } from './constants';

/** Exponential backoff with full jitter, on a monotonic clock. */
export class Backoff {
  failures = 0;
  /** When the next attempt is allowed. */
  nextAt = 0;

  constructor(private readonly random: () => number = Math.random) {}

  ready(now: number): boolean {
    return now >= this.nextAt;
  }

  fail(now: number, retryAfterMs = 0): void {
    const delay = Math.min(BACKOFF_MIN_MS * 2 ** this.failures, BACKOFF_MAX_MS);
    this.failures++;
    this.nextAt = now + Math.max(this.random() * delay, Math.min(retryAfterMs, RETRY_AFTER_MAX_MS));
  }

  reset(): void {
    this.failures = 0;
    this.nextAt = 0;
  }
}
