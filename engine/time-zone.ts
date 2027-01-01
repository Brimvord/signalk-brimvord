import { BUCKET_MS } from './kinds/window.ts';

/** Finds the days of a time zone. */
export interface Calendar {
  /** The local day that `ts` is in, from midnight to the next midnight. */
  day(ts: number): { start: number; end: number };
}

/** Longer than any day, also the one when daylight saving time ends. */
const MAX_DAY_BUCKETS = (26 * 60 * 60 * 1000) / BUCKET_MS;

/** Throws RangeError when `timeZone` is not an IANA name. */
export function createCalendar(timeZone: string): Calendar {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  let day = { start: 0, end: 0 };
  return {
    day(ts) {
      if (ts < day.start || ts >= day.end) {
        // Searching for where the date changes, instead of calculating it, is also
        // right for days of 23 or 25 hours, and for those that start at 01:00. It is
        // enough to look at whole buckets: every offset from UTC is a multiple of them.
        const date = format.format(ts);
        const sameDate = (bucket: number) => format.format(bucket * BUCKET_MS) === date;
        const bucket = Math.floor(ts / BUCKET_MS);
        const before = search(bucket, bucket - MAX_DAY_BUCKETS, sameDate);
        const after = search(bucket, bucket + MAX_DAY_BUCKETS, sameDate);
        day = { start: (before + 1) * BUCKET_MS, end: after * BUCKET_MS };
      }
      return day;
    },
  };
}

/** The number closest to `inside` that is not inside. `outside` is not. */
function search(inside: number, outside: number, isInside: (n: number) => boolean): number {
  while (Math.abs(outside - inside) > 1) {
    const middle = Math.trunc((inside + outside) / 2);
    if (isInside(middle)) inside = middle;
    else outside = middle;
  }
  return outside;
}
