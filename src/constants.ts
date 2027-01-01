export const PLUGIN_ID = 'signalk-brimvord';

/** The one place the default API address is defined. */
export const DEFAULT_API_URL = 'https://ibvimzfbkthpyjlpxotn.supabase.co/functions/v1/agent';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const TICK_MS = SECOND;
export const CONFIG_POLL_MS = 30 * SECOND;
export const PREVIEW_MS = 5 * SECOND;
export const STATUS_MS = 5 * SECOND;
/** How often an archived boat checks whether it has been restored. */
export const ARCHIVED_POLL_MS = HOUR;
/** Failed config requests in a row before trying the other known API address. */
export const FAILURES_BEFORE_OTHER_URL = 5;

/** Time for signals to appear after start before the first catalog is sent. */
export const CATALOG_FIRST_MS = 20 * SECOND;
export const CATALOG_SCAN_MS = MINUTE;
export const CATALOG_FULL_MS = DAY;
/** Signals per catalog request. The server adds each part to what it already has. */
export const CATALOG_CHUNK = 200;

export const HEARTBEAT_MS = 5 * MINUTE;
export const POSITION_DISTANCE_M = 25;
/** A position source that has been silent this long gives way to the next one. */
export const POSITION_STALE_MS = MINUTE;
/** Speed, course and heading join a position only when measured this close to it. */
export const NAVIGATION_MAX_AGE_MS = 30 * SECOND;
/** Changes per minute before an on/off value or a notification is sampled instead of sent at once. */
export const EVENTS_PER_MINUTE = 20;

/** Time for notifications to come back after a start before they count as removed. */
export const NOTIFICATION_MISSING_MS = 5 * MINUTE;
/** How often the list of active notifications is saved, when it has changed. */
export const NOTIFICATION_SAVE_MS = MINUTE;

export const MAX_BATCH_ITEMS = 2000;
/** The API accepts 1 MiB. This leaves room for the envelope and `dropped`. */
export const MAX_BODY_BYTES = 900_000;
export const MAX_VALUE_BYTES = 16_384;

export const BUFFER_MAX_AGE_MS = 7 * DAY;
/** Safety net so that a long outage cannot fill the disk. */
export const BUFFER_MAX_BYTES = 100 * 1024 * 1024;
export const NOTIFICATION_BUFFER_MAX_BYTES = 10 * 1024 * 1024;
/** Limit for unsent items in memory, only reached when the disk is not writable. */
export const BUFFER_MAX_MEMORY_ITEMS = 20_000;
export const SPILL_MS = 10 * MINUTE;

export const REQUEST_TIMEOUT_MS = 30 * SECOND;
export const BACKOFF_MIN_MS = SECOND;
export const BACKOFF_MAX_MS = 5 * MINUTE;
export const RETRY_AFTER_MAX_MS = HOUR;
