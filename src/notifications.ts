import { EVENTS_PER_MINUTE, NOTIFICATION_MISSING_MS } from './constants';
import type { Notification, NotificationState } from './contract';

export const NOTIFICATIONS_PREFIX = 'notifications.';

const MINUTE_MS = 60_000;
const MAX_MESSAGE_LENGTH = 1024;
const METHODS = ['visual', 'sound'] as const;
const QUIET_STATES = new Set<unknown>(['nominal', 'normal']);
const ACTIVE_STATES = new Set<unknown>(['alert', 'warn', 'alarm', 'emergency']);

type Content = Pick<Notification, 'state' | 'message' | 'method'>;

const REMOVED: Content = { state: null, message: '', method: [] };

/** Path and source of a notification. */
export type NotificationKey = [path: string, source: string];

interface Entry {
  path: string;
  source: string;
  /** The content in Signal K now, and since when. Missing if not seen since `start`. */
  latest?: { content: Content; text: string; ts: number };
  /** The content last emitted since `start`, as text. */
  sent?: string;
  /** Whether Brimvord has been told that the notification is active. */
  active: boolean;
  /** Changes sent since `windowAt`, to limit a notification that flutters. */
  changes: number;
  windowAt: number;
}

export interface NotificationTrackerOptions {
  emit: (notification: Notification) => void;
  /** Wall clock, for timestamps. */
  now: () => number;
  /** The notifications Brimvord was told are active before a restart. */
  active: NotificationKey[];
}

/**
 * Decides which notifications to send. `now` is always a monotonic time in
 * milliseconds, `ts` a timestamp from Signal K.
 */
export class NotificationTracker {
  private entries = new Map<string, Entry>();
  private startedAt = 0;

  constructor(private readonly options: NotificationTrackerOptions) {
    for (const [path, source] of options.active) this.addEntry(path, source, true);
  }

  /** Begins a new snapshot: every active notification is sent when it is seen next. */
  start(now: number): void {
    this.startedAt = now;
    const active = this.active;
    this.entries.clear();
    for (const [path, source] of active) this.addEntry(path, source, true);
  }

  /** The notifications Brimvord has been told are active. */
  get active(): NotificationKey[] {
    return [...this.entries.values()]
      .filter((entry) => entry.active)
      .map(({ path, source }) => [path, source]);
  }

  update(path: string, source: string, ts: number, value: unknown, now: number): void {
    const content = toContent(value);
    if (!content) return;
    const entry = this.entries.get(keyOf(path, source)) ?? this.addEntry(path, source, false);
    const text = JSON.stringify(content);
    // The timestamp tells when the content changed, not when it was last repeated.
    if (entry.latest?.text !== text) entry.latest = { content, text, ts };
    this.send(entry, now);
  }

  /** Sends what had to wait, and what has disappeared. Call about once a second. */
  collect(now: number): void {
    for (const [key, entry] of this.entries) {
      if (!entry.latest && now - this.startedAt >= NOTIFICATION_MISSING_MS) {
        entry.latest = {
          content: REMOVED,
          text: JSON.stringify(REMOVED),
          ts: this.options.now(),
        };
      }
      this.send(entry, now);
      const gone = entry.latest?.content.state === null && !entry.active;
      if (gone && now - entry.windowAt >= MINUTE_MS) this.entries.delete(key);
    }
  }

  private addEntry(path: string, source: string, active: boolean): Entry {
    const entry: Entry = { path, source, active, changes: 0, windowAt: -Infinity };
    this.entries.set(keyOf(path, source), entry);
    return entry;
  }

  private send(entry: Entry, now: number): void {
    const { path, source, latest } = entry;
    if (!latest || latest.text === entry.sent) return;
    const active = ACTIVE_STATES.has(latest.content.state);
    // Brimvord has never heard of it, and there is nothing to tell.
    if (entry.sent === undefined && !entry.active && !active) return;
    if (now - entry.windowAt >= MINUTE_MS) {
      entry.windowAt = now;
      entry.changes = 0;
    }
    if (entry.changes >= EVENTS_PER_MINUTE) return;
    entry.changes++;
    entry.sent = latest.text;
    entry.active = active;
    this.options.emit({
      path,
      source,
      ...latest.content,
      ts: new Date(latest.ts).toISOString(),
    });
  }
}

const keyOf = (path: string, source: string) => `${path}\n${source}`;

/** A copy, because Signal K may change the value later. Undefined if it is not a notification. */
function toContent(value: unknown): Content | undefined {
  if (value === null) return REMOVED;
  if (typeof value !== 'object') return undefined;
  const { state, message, method } = value as Record<string, unknown>;
  if (!QUIET_STATES.has(state) && !ACTIVE_STATES.has(state)) return undefined;
  const content: Content = {
    state: state as NotificationState,
    message:
      typeof message === 'string' ? Array.from(message).slice(0, MAX_MESSAGE_LENGTH).join('') : '',
    method: METHODS.filter((name) => Array.isArray(method) && method.includes(name)),
  };
  // This is what Signal K Server turns null into.
  const removed = state === 'normal' && !content.message && content.method.length === 0;
  return removed ? REMOVED : content;
}
