// A sum over a period that moves with time, kept in buckets of 5 minutes instead
// of every measurement. Times are milliseconds since 1970.

export const BUCKET_MS = 5 * 60 * 1000;

/** Plain JSON, as it is saved in the state. */
export interface Window {
  /** The first of the closed buckets, counted from 1970. */
  first: number;
  /**
   * The closed buckets in order, as [number of equal buckets, sum in each, unknown
   * time in each]. Long periods where nothing happens then take no space.
   */
  closed: [count: number, sum: number, unknownMs: number][];
  /** The bucket after the closed ones, which is not full yet. */
  open: { bucket: number; sum: number; knownMs: number };
}

export interface Total {
  sum: number;
  knownMs: number;
}

export function createWindow(ts: number): Window {
  const bucket = Math.floor(ts / BUCKET_MS);
  return { first: bucket, closed: [], open: { bucket, sum: 0, knownMs: 0 } };
}

/**
 * Moves the window from the time it has reached to `to`. `amount` gives what to add
 * for a part of that time, or is null when the time is unknown. Nothing before
 * `keepFrom` is needed any more.
 */
export function advance(
  window: Window,
  from: number,
  to: number,
  keepFrom: number,
  amount: ((from: number, to: number) => number) | null,
): void {
  if (from < keepFrom) {
    from = Math.min(keepFrom, to);
    const bucket = Math.floor(from / BUCKET_MS);
    if (bucket > window.open.bucket) {
      Object.assign(window, createWindow(from));
      latest.delete(window);
    }
  }
  while (from < to) {
    const { open } = window;
    const end = Math.min(to, (open.bucket + 1) * BUCKET_MS);
    if (amount) {
      open.sum += amount(from, end);
      open.knownMs += end - from;
    }
    if (end === (open.bucket + 1) * BUCKET_MS) close(window);
    from = end;
  }
  while (window.closed.length > 0 && (window.first + 1) * BUCKET_MS <= keepFrom) {
    const oldest = window.closed[0]!;
    latest.delete(window);
    const passed = Math.min(oldest[0], Math.floor(keepFrom / BUCKET_MS) - window.first);
    window.first += passed;
    oldest[0] -= passed;
    if (oldest[0] === 0) window.closed.shift();
  }
}

function close(window: Window): void {
  latest.delete(window);
  const { bucket, sum, knownMs } = window.open;
  const rounded = Number(sum.toPrecision(8)); // an energy can have many decimals
  const unknownMs = BUCKET_MS - knownMs;
  const last = window.closed.at(-1);
  if (last && last[1] === rounded && last[2] === unknownMs) last[0]++;
  else window.closed.push([1, rounded, unknownMs]);
  window.open = { bucket: bucket + 1, sum: 0, knownMs: 0 };
}

/**
 * What the window has from `from` until `reached`, the time it was moved to. A
 * bucket that is only partly in the period counts in proportion, or as a whole when
 * it cannot be divided.
 */
export function total(window: Window, from: number, reached: number, whole = false): Total {
  const { open, closed } = window;
  const inside = wholeRuns(window, from);
  let { sum, knownMs } = inside;
  const partial = closed[inside.before];
  if (partial && from < inside.start) {
    const buckets = (inside.start - from) / BUCKET_MS;
    sum += partial[1] * (whole ? Math.ceil(buckets) : buckets);
    knownMs += (BUCKET_MS - partial[2]) * buckets;
  }
  const openStart = open.bucket * BUCKET_MS;
  const share =
    openStart >= from ? 1 : reached <= from ? 0 : (reached - from) / (reached - openStart);
  sum += open.sum * (whole ? Math.ceil(share) : share);
  knownMs += open.knownMs * share;
  return { sum, knownMs };
}

/** The items of `closed` after `before`, which begin at `start`. */
interface Runs extends Total {
  before: number;
  start: number;
}

/**
 * The latest result for each window, until its closed buckets change. It is not
 * saved, but always calculated in the same way from what is.
 */
const latest = new WeakMap<Window, Runs>();

/** Adds the items of `closed` that are completely after `from`. */
function wholeRuns(window: Window, from: number): Runs {
  const { closed, open } = window;
  const startOf = ({ before, start }: Runs) => start - (closed[before]?.[0] ?? 0) * BUCKET_MS;
  const known = latest.get(window);
  if (known && known.start >= from && (known.before < 0 || startOf(known) < from)) return known;

  const runs = { sum: 0, knownMs: 0, before: closed.length - 1, start: open.bucket * BUCKET_MS };
  while (runs.before >= 0 && startOf(runs) >= from) {
    const [count, sum, unknownMs] = closed[runs.before]!;
    runs.sum += sum * count;
    runs.knownMs += (BUCKET_MS - unknownMs) * count;
    runs.start = startOf(runs);
    runs.before--;
  }
  latest.set(window, runs);
  return runs;
}
