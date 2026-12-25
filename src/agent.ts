import { ApiClient, type Result, parseApiUrl } from './api';
import { Backoff } from './backoff';
import { type Batch, DataBuffer } from './buffer';
import { Catalog } from './catalog';
import {
  ARCHIVED_POLL_MS,
  CATALOG_FIRST_MS,
  CATALOG_SCAN_MS,
  CONFIG_POLL_MS,
  DEFAULT_API_URL,
  FAILURES_BEFORE_OTHER_URL,
  MAX_BATCH_ITEMS,
  PLUGIN_ID,
  PREVIEW_MS,
  SPILL_MS,
  STATUS_MS,
  TICK_MS,
} from './constants';
import type { CatalogRequest, CatalogSignal, ConfigResponse, IngestRequest } from './contract';
import { messages } from './messages';
import { Sampler } from './sampler';
import { type Delta, type SignalKApp, isSendable, parseTimestamp, readNavigation } from './signalk';
import { Storage } from './storage';
import * as validate from './validators';

export interface Settings {
  pairingCode?: string;
  advanced?: { apiUrl?: string };
}

export interface AgentOptions {
  version: string;
  platform: string;
  /** Wall clock, for timestamps. */
  now?: () => number;
  /** Clock that never jumps, for scheduling. */
  monotonic?: () => number;
  random?: () => number;
}

/**
 * - `unpaired`: no token.
 * - `pairing`: exchanging the pairing code for a token.
 * - `running`: collecting and sending.
 * - `archived`: token kept, nothing collected or sent until the boat is restored.
 */
type Mode = 'unpaired' | 'pairing' | 'running' | 'archived';

/**
 * The plugin's main loop. `tick` runs once a second and starts whatever is due,
 * with at most one request at a time per kind (configuration, ingest, catalog).
 */
export class Agent {
  private mode: Mode = 'unpaired';
  /** Why the plugin is `unpaired`, when there is more to say than that a code is missing. */
  private problem: string | undefined;
  private token: string | undefined;
  private pairingCode: string | undefined;

  private readonly storage: Storage;
  private readonly buffer: DataBuffer;
  private readonly sampler: Sampler;
  private readonly catalog: Catalog;
  private readonly api: ApiClient;
  private readonly urlOverridden: boolean;

  private config: ConfigResponse | undefined;
  private etag: string | undefined;
  private configAt = 0;
  private catalogAt = 0;
  private previewAt = 0;
  /** End of the live preview on the monotonic clock. */
  private previewUntil = 0;
  private statusAt = 0;
  private flushSlot = -1;
  private flush = false;
  private eventPending = false;
  private lastSentAt: number | undefined;
  private lastSpillAt = 0;
  private contacted = false;

  private readonly pairBackoff: Backoff;
  private readonly configBackoff: Backoff;
  private readonly ingestBackoff: Backoff;
  private readonly catalogBackoff: Backoff;
  /** The last ingest failure was a missing connection, not an answer from the server. */
  private ingestOffline = false;

  private readonly busy = new Set<string>();
  private unsubscribes: (() => void)[] = [];
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private lastStatus = '';

  private readonly now: () => number;
  private readonly monotonic: () => number;

  constructor(
    private readonly app: SignalKApp,
    private readonly settings: Settings,
    private readonly options: AgentOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    const random = options.random ?? Math.random;
    this.pairBackoff = new Backoff(random);
    this.configBackoff = new Backoff(random);
    this.ingestBackoff = new Backoff(random);
    this.catalogBackoff = new Backoff(random);

    const logError = (msg: string) => app.error(msg);
    this.storage = new Storage(app.getDataDirPath(), logError);
    this.buffer = new DataBuffer({ storage: this.storage, now: this.now, logError });
    this.catalog = new Catalog(app);
    this.sampler = new Sampler({
      units: (path, source) => this.catalog.unitsOf(path, source),
      navigation: (ts) => readNavigation(app, ts),
      emit: (item) => {
        const valid =
          item.kind === 'measurement'
            ? validate.measurement(item.data)
            : validate.position(item.data);
        if (valid) this.buffer.add(item);
      },
      phase: random(),
    });

    const override = settings.advanced?.apiUrl?.trim();
    this.urlOverridden = Boolean(override);
    const url = parseApiUrl(override || this.storage.get('apiUrl') || DEFAULT_API_URL);
    this.api = new ApiClient(url ?? '', `${PLUGIN_ID}/${options.version}`);
  }

  start(): void {
    if (!this.api.baseUrl) {
      this.app.setPluginError(messages.invalidUrl);
      return;
    }
    const start = this.monotonic();
    this.catalogAt = start + CATALOG_FIRST_MS;
    this.token = this.storage.readToken();
    const code = this.settings.pairingCode?.trim().toUpperCase();
    if (code && validate.pairRequest(this.pairRequest(code))) {
      this.pairingCode = code;
      this.mode = 'pairing';
    } else if (this.token) {
      if (code) this.app.error(messages.codeFormat);
      this.run();
    } else {
      this.problem = code
        ? messages.codeFormat
        : this.storage.get('revoked')
          ? messages.revoked
          : undefined;
    }
    this.updateStatus();
    this.timer = setInterval(() => {
      this.tick().catch((err: Error) => this.app.error(`Unexpected error: ${err.message}`));
    }, TICK_MS);
  }

  /** Stops everything and saves unsent data. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.unsubscribe();
    this.api.close();
    this.saveUnsent();
  }

  /** Writes unsent data to disk. Synchronous, so it can run while the process exits. */
  saveUnsent(): void {
    if (this.buffer.inMemory > 0) this.buffer.spill();
  }

  /** The interval set in Brimvord, in seconds. */
  get intervalS(): number | undefined {
    return this.config?.interval_s;
  }

  /** Resolves when the requests started by this tick are finished. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.monotonic();
    const tasks: Promise<void>[] = [];
    if (this.mode === 'pairing' && this.pairBackoff.ready(now)) {
      tasks.push(this.once('pair', () => this.pair()));
    }
    if (this.mode === 'running') {
      this.sampler.collect(now);
      const slot = this.sampler.slot(now, (this.config?.interval_s ?? 60) * 1000);
      if (slot !== this.flushSlot) {
        this.flushSlot = slot;
        this.flush = true;
      }
      if (this.eventPending) this.flush = true;
      this.eventPending = false;
      this.spillIfDue(now);
      if (this.ingestBackoff.ready(now)) {
        tasks.push(this.once('ingest', () => this.sendNext()));
      }
      if (this.catalogBackoff.ready(now)) {
        if (now < this.previewUntil) {
          if (now >= this.previewAt) tasks.push(this.once('catalog', () => this.sendPreview()));
        } else if (now >= this.catalogAt) {
          tasks.push(this.once('catalog', () => this.sendCatalog()));
        }
      }
    }
    if (
      (this.mode === 'running' || this.mode === 'archived') &&
      now >= this.configAt &&
      this.configBackoff.ready(now)
    ) {
      tasks.push(this.once('config', () => this.pollConfig()));
    }
    if (now - this.statusAt >= STATUS_MS) this.updateStatus();
    await Promise.all(tasks);
  }

  private async once(name: string, task: () => Promise<void>): Promise<void> {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    try {
      await task();
    } finally {
      this.busy.delete(name);
    }
  }

  // --- Pairing and state changes -------------------------------------------

  private pairRequest(code: string) {
    return {
      code,
      agent: {
        name: PLUGIN_ID,
        version: this.options.version,
        signalk_version: this.app.config?.version ?? 'unknown',
        platform: this.options.platform,
      },
    };
  }

  private async pair(): Promise<void> {
    const code = this.pairingCode as string;
    const result = await this.api.request({
      method: 'POST',
      path: '/v1/pair',
      body: Buffer.from(JSON.stringify(this.pairRequest(code))),
      response: validate.pairResponse,
    });
    if (this.stopped && result.kind !== 'ok') return;
    if (result.kind === 'ok') {
      this.token = result.data.token;
      try {
        this.storage.writeToken(this.token);
      } catch (err) {
        const reason = (err as NodeJS.ErrnoException).code;
        this.app.error(`Could not save the device token, it is lost at restart: ${reason}`);
      }
      // The token may belong to another boat, with other signals selected.
      this.storage.set({ revoked: undefined, config: undefined });
      this.removePairingCode();
      if (!this.stopped) this.run();
    } else if (result.kind === 'retry') {
      this.pairBackoff.fail(this.monotonic(), result.retryAfterMs);
      this.app.debug(`Pairing failed: ${result.reason}`);
    } else {
      this.app.error(
        `Pairing code not accepted (${result.kind === 'rejected' ? result.reason : result.kind})`,
      );
      this.removePairingCode();
      this.problem = result.kind === 'archived' ? messages.archived : messages.codeRejected;
      // An old code saved again by mistake must not stop a working pairing.
      if (this.token) this.run();
      else this.mode = 'unpaired';
    }
    this.updateStatus();
  }

  private removePairingCode(): void {
    this.pairingCode = undefined;
    if (this.stopped) return;
    const { pairingCode: _used, ...rest } = this.settings;
    this.app.savePluginOptions(rest, (err) => {
      if (err) this.app.error('Could not remove the used pairing code from the settings');
    });
  }

  private run(): void {
    this.mode = 'running';
    this.configAt = 0;
    this.etag = undefined;
    this.lastSpillAt = this.monotonic();
    const saved = this.storage.get('config');
    if (saved) this.applySignals(saved);
  }

  private revoke(): void {
    this.app.error('The device token has been revoked');
    this.pause();
    this.mode = 'unpaired';
    this.problem = messages.revoked;
    this.token = undefined;
    this.storage.deleteToken();
    this.storage.set({ revoked: true, config: undefined });
    this.updateStatus();
  }

  private archive(): void {
    if (this.mode !== 'archived') {
      this.app.error('The boat is archived in Brimvord');
      this.pause();
      this.mode = 'archived';
    }
    this.configAt = this.monotonic() + ARCHIVED_POLL_MS;
    this.updateStatus();
  }

  /** Stops collecting, but keeps everything not yet sent. */
  private pause(): void {
    this.unsubscribe();
    this.config = undefined;
    this.previewUntil = 0;
    this.saveUnsent();
  }

  /**
   * Handles the outcomes that are the same for every authenticated request.
   * Returns false when the caller must not act on the result.
   */
  private accept(result: Result<unknown>): boolean {
    if (this.stopped || (this.mode !== 'running' && this.mode !== 'archived')) return false;
    if (result.kind === 'unauthorized') this.revoke();
    else if (result.kind === 'archived') this.archive();
    else return true;
    return false;
  }

  // --- Configuration -------------------------------------------------------

  private async pollConfig(): Promise<void> {
    this.configAt = this.monotonic() + CONFIG_POLL_MS;
    const result = await this.api.request({
      method: 'GET',
      path: '/v1/config',
      token: this.token,
      etag: this.etag,
      response: validate.configResponse,
    });
    if (!this.accept(result)) return;
    const now = this.monotonic();
    if (result.kind !== 'ok' && result.kind !== 'unchanged') {
      this.configBackoff.fail(now, result.kind === 'retry' ? result.retryAfterMs : undefined);
      this.app.debug(`Configuration request failed: ${describe(result)}`);
      if (this.configBackoff.failures % FAILURES_BEFORE_OTHER_URL === 0) this.tryOtherUrl();
      if (this.mode === 'archived') this.configAt = now + ARCHIVED_POLL_MS;
      return;
    }
    this.contacted = true;
    this.configBackoff.reset();
    // The connection is back, so do not wait out a long delay before sending.
    if (this.ingestOffline) {
      this.ingestBackoff.reset();
      this.catalogBackoff.reset();
      this.ingestOffline = false;
    }
    if (this.mode === 'archived') {
      this.run();
      this.configAt = now + CONFIG_POLL_MS;
    }
    if (result.kind === 'ok') {
      this.etag = result.etag;
      this.applySignals(result.data);
      this.applyPreview(result.data, result.serverTime ?? this.now());
      this.storage.set({ config: { ...result.data, preview: { active: false } } });
      await this.considerUrl(result.data.api_url);
    }
  }

  private applySignals(config: ConfigResponse): void {
    const changed =
      !this.config ||
      this.config.interval_s !== config.interval_s ||
      JSON.stringify(this.config.signals) !== JSON.stringify(config.signals);
    this.config = config;
    if (!changed) return;
    this.sampler.configure(config.signals, config.interval_s);
    this.unsubscribe();
    const paths = this.sampler.paths;
    if (paths.length === 0) return;
    this.app.subscriptionmanager.subscribe(
      {
        context: 'vessels.self',
        subscribe: paths.map((path) => ({ path, policy: 'instant' as const })),
      },
      this.unsubscribes,
      (err) => this.app.error(`Subscription failed: ${String(err)}`),
      (delta) => this.onDelta(delta),
    );
  }

  private unsubscribe(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
  }

  private applyPreview(config: ConfigResponse, serverTime: number): void {
    const { active, until } = config.preview;
    // Measured against the server's clock, since the onboard clock may be wrong.
    const remaining = active && until ? Date.parse(until) - serverTime : 0;
    this.previewUntil = remaining > 0 ? this.monotonic() + remaining : 0;
    if (!this.previewUntil) this.catalog.endPreview();
  }

  /** Moves to a new API address from the server, once it has answered correctly there. */
  private async considerUrl(input: unknown): Promise<void> {
    if (this.urlOverridden || typeof input !== 'string') return;
    const url = parseApiUrl(input);
    if (!url || url === this.api.baseUrl) return;
    const candidate = new ApiClient(url, `${PLUGIN_ID}/${this.options.version}`);
    const result = await candidate.request({
      method: 'GET',
      path: '/v1/config',
      token: this.token,
      response: validate.configResponse,
    });
    candidate.close();
    if (result.kind !== 'ok' || this.stopped) return;
    this.api.baseUrl = url;
    this.etag = undefined;
    this.storage.set({ apiUrl: url });
  }

  /** Alternates between the address from the server and the default one. */
  private tryOtherUrl(): void {
    const fromServer = this.storage.get('apiUrl');
    if (this.urlOverridden || !fromServer) return;
    this.api.baseUrl = this.api.baseUrl === fromServer ? DEFAULT_API_URL : fromServer;
    this.etag = undefined;
  }

  // --- Collecting and sending ----------------------------------------------

  private onDelta(delta: Delta): void {
    if (delta.context !== this.app.selfContext && delta.context !== 'vessels.self') return;
    const now = this.monotonic();
    const before = this.buffer.queued;
    for (const update of delta.updates ?? []) {
      if (!update.$source || !update.values) continue;
      const ts = parseTimestamp(update.timestamp) ?? this.now();
      for (const { path, value } of update.values) {
        if (isSendable(value)) this.sampler.update(path, update.$source, ts, value, now);
      }
    }
    // Only on/off values are queued straight from an update. They are sent at the next tick.
    if (this.buffer.queued > before) this.eventPending = true;
  }

  private async sendNext(): Promise<void> {
    const batch = await this.buffer.next(this.flush);
    // After a retry or a full batch there may be more to send right away.
    this.flush &&= this.buffer.queued > 0;
    if (!batch) return;
    const result = await this.postBatch(batch);
    if (!this.accept(result)) return;
    const now = this.monotonic();
    switch (result.kind) {
      case 'ok': {
        this.buffer.delivered();
        this.ingestBackoff.reset();
        this.ingestOffline = false;
        this.contacted = true;
        this.lastSentAt = now;
        const rejected = result.data.rejected.length;
        if (rejected > 0) this.app.error(`Brimvord rejected ${rejected} items in a batch`);
        break;
      }
      case 'too-large':
        this.buffer.split();
        break;
      case 'retry':
        if (this.ingestBackoff.failures === 0) this.lastSpillAt = now;
        this.ingestBackoff.fail(now, result.retryAfterMs);
        this.ingestOffline = result.network;
        this.app.debug(`Sending failed: ${result.reason}`);
        break;
      default:
        this.buffer.discard();
        this.app.error(`Batch dropped: ${describe(result)}`);
    }
  }

  private async postBatch(batch: Batch) {
    const request = { v: 1, ...batch };
    delete request.segment;
    if (!validate.ingestRequest(request)) return invalidRequest;
    return this.api.request({
      method: 'POST',
      path: '/v1/ingest',
      token: this.token,
      body: Buffer.from(JSON.stringify(request satisfies IngestRequest)),
      response: validate.ingestResponse,
    });
  }

  /** While sending fails, moves data to disk in large and infrequent pieces. */
  private spillIfDue(now: number): void {
    if (this.ingestBackoff.failures === 0 || this.busy.has('ingest')) return;
    const due = this.buffer.queued >= MAX_BATCH_ITEMS || now - this.lastSpillAt >= SPILL_MS;
    if (!due) return;
    this.lastSpillAt = now;
    this.saveUnsent();
  }

  // --- Catalog and preview -------------------------------------------------

  private async sendCatalog(): Promise<void> {
    const now = this.monotonic();
    const signals = this.catalog.scan();
    this.sampler.reclassify();
    if (await this.postSignals(this.catalog.pending(signals, now), false)) {
      this.catalogAt = now + CATALOG_SCAN_MS;
    }
  }

  /**
   * The contract has no endpoint for preview values yet. The catalog holds the
   * latest value of every signal and never stores history, which is what a
   * preview needs.
   */
  private async sendPreview(): Promise<void> {
    this.previewAt = this.monotonic() + PREVIEW_MS;
    await this.postSignals(this.catalog.previewUpdates(this.catalog.scan()), true);
  }

  /** Returns true when everything was sent or refused for good. */
  private async postSignals(signals: CatalogSignal[], preview: boolean): Promise<boolean> {
    let rest = signals;
    while (rest.length > 0) {
      const chunk = this.catalog.chunk(rest);
      const request: CatalogRequest = { v: 1, signals: chunk };
      const result = validate.catalogRequest(request)
        ? await this.api.request({
            method: 'POST',
            path: '/v1/catalog',
            token: this.token,
            body: Buffer.from(JSON.stringify(request)),
            response: validate.catalogResponse,
          })
        : invalidRequest;
      if (!this.accept(result)) return false;
      if (result.kind === 'retry') {
        this.catalogBackoff.fail(this.monotonic(), result.retryAfterMs);
        this.app.debug(`Sending the catalog failed: ${result.reason}`);
        this.updateStatus();
        return false;
      }
      if (result.kind === 'too-large' && this.catalog.shrink(chunk.length)) continue;
      if (result.kind !== 'ok') {
        this.app.error(`Catalog dropped: ${describe(result)}`);
        this.catalog.refused = true;
      }
      this.catalogBackoff.reset();
      this.catalog.markSent(chunk);
      if (preview) this.catalog.markPreviewed(chunk);
      rest = rest.slice(chunk.length);
    }
    // Also when nothing was left to send, so that an earlier failure is not shown any longer.
    this.catalogBackoff.reset();
    return true;
  }

  /** When a failed catalog is sent again, or undefined if that is happening now. */
  private nextCatalogAttempt(now: number): Date | undefined {
    const dueAt = now < this.previewUntil ? this.previewAt : this.catalogAt;
    const wait = Math.max(dueAt, this.catalogBackoff.nextAt) - now;
    return wait > 0 ? new Date(this.now() + wait) : undefined;
  }

  // --- Status --------------------------------------------------------------

  private updateStatus(): void {
    const now = this.monotonic();
    this.statusAt = now;
    if (this.stopped) return;
    const [isError, message] = this.describeState(now);
    if (message === this.lastStatus) return;
    this.lastStatus = message;
    if (isError) this.app.setPluginError(message);
    else this.app.setPluginStatus(message);
  }

  private describeState(now: number): [isError: boolean, message: string] {
    switch (this.mode) {
      case 'unpaired':
        return this.problem ? [true, this.problem] : [false, messages.waitingForCode];
      case 'pairing':
        return this.pairBackoff.failures > 0
          ? [true, messages.pairingNoContact]
          : [false, messages.pairing];
      case 'archived':
        return [true, messages.archived];
      case 'running':
        if (this.configBackoff.failures > 0 || this.ingestBackoff.failures > 0) {
          return [true, messages.noContact(this.buffer.total)];
        }
        if (!this.contacted) return [false, messages.connecting];
        if (this.catalogBackoff.failures > 0) {
          return [true, messages.catalogFailed(this.nextCatalogAttempt(now))];
        }
        if (this.catalog.refused) return [true, messages.catalogRefused];
        if (this.sampler.paths.length === 0) return [false, messages.noSignals];
        if (this.lastSentAt === undefined) return [false, messages.nothingSent];
        return [
          false,
          messages.lastSent(Math.round((now - this.lastSentAt) / 1000), this.buffer.stored),
        ];
    }
  }
}

const invalidRequest = { kind: 'rejected', reason: 'does not follow the contract' } as const;

function describe(result: Result<unknown>): string {
  return 'reason' in result ? result.reason : result.kind;
}
