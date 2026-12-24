import http from 'node:http';
import https from 'node:https';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { REQUEST_TIMEOUT_MS } from './constants';
import * as validate from './validators';

const gzipAsync = promisify(gzip);

const MIN_COMPRESS_BYTES = 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type Result<T> =
  | { kind: 'ok'; data: T; etag?: string; serverTime?: number }
  | { kind: 'unchanged'; serverTime?: number }
  | { kind: 'unauthorized' }
  | { kind: 'archived' }
  /** The request is wrong and must not be sent again. */
  | { kind: 'rejected'; reason: string }
  | { kind: 'too-large' }
  /** `network` is true when no valid answer came back at all. */
  | { kind: 'retry'; network: boolean; reason: string; retryAfterMs?: number };

export interface RequestOptions<T> {
  method: 'GET' | 'POST';
  path: string;
  token?: string;
  etag?: string;
  body?: Buffer;
  response: (data: unknown) => data is T;
}

/** Returns the normalized address, or null if it is not an acceptable one. */
export function parseApiUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
  if (!secure || url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, '');
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export class ApiClient {
  private readonly agents = {
    'http:': new http.Agent({ keepAlive: true, maxSockets: 3 }),
    'https:': new https.Agent({ keepAlive: true, maxSockets: 3 }),
  };
  private readonly active = new Set<http.ClientRequest>();
  private closed = false;

  constructor(
    public baseUrl: string,
    private readonly userAgent: string,
  ) {}

  async request<T>(options: RequestOptions<T>): Promise<Result<T>> {
    let raw: RawResponse;
    try {
      raw = await this.send(options);
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code ?? 'request failed';
      return { kind: 'retry', network: true, reason };
    }
    return interpret(raw, options.response);
  }

  /** Aborts requests in progress and closes idle connections. */
  close(): void {
    this.closed = true;
    for (const req of this.active) req.destroy();
    this.agents['http:'].destroy();
    this.agents['https:'].destroy();
  }

  private async send<T>(options: RequestOptions<T>): Promise<RawResponse> {
    const url = new URL(this.baseUrl + options.path);
    const headers: http.OutgoingHttpHeaders = {
      accept: 'application/json',
      'user-agent': this.userAgent,
    };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.etag) headers['if-none-match'] = options.etag;
    let body = options.body;
    if (body) {
      headers['content-type'] = 'application/json';
      if (body.length >= MIN_COMPRESS_BYTES) {
        body = await gzipAsync(body);
        headers['content-encoding'] = 'gzip';
      }
      headers['content-length'] = body.length;
    }
    return this.exchange(url, options.method, headers, body, true);
  }

  private exchange(
    url: URL,
    method: string,
    headers: http.OutgoingHttpHeaders,
    body: Buffer | undefined,
    mayRetry: boolean,
  ): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('client closed'));
      const secure = url.protocol === 'https:';
      const req = (secure ? https : http).request(url, {
        method,
        headers,
        agent: secure ? this.agents['https:'] : this.agents['http:'],
      });
      this.active.add(req);
      const timer = setTimeout(
        () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
        REQUEST_TIMEOUT_MS,
      );
      const finish = () => {
        clearTimeout(timer);
        this.active.delete(req);
      };
      const fail = (err: NodeJS.ErrnoException) => {
        finish();
        // The server may close an idle kept-alive connection just as it is reused.
        if (mayRetry && req.reusedSocket && err.code === 'ECONNRESET' && !this.closed) {
          this.exchange(url, method, headers, body, false).then(resolve, reject);
        } else {
          reject(err);
        }
      };
      req.on('error', fail);
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) req.destroy(new Error('response too large'));
          else chunks.push(chunk);
        });
        res.on('error', fail);
        res.on('end', () => {
          finish();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.end(body);
    });
  }
}

function interpret<T>(raw: RawResponse, isValid: (data: unknown) => data is T): Result<T> {
  const { status, headers } = raw;
  const date = Date.parse(headers.date ?? '');
  const serverTime = Number.isNaN(date) ? undefined : date;
  if (status === 304) return { kind: 'unchanged', serverTime };

  let data: unknown;
  try {
    data = JSON.parse(raw.body);
  } catch {
    data = undefined;
  }

  if (status === 200) {
    // Anything else than the contract (for example a login page on a marina
    // network) is not from the API. Retries are safe, so treat it as no contact.
    return isValid(data)
      ? { kind: 'ok', data, etag: headers.etag, serverTime }
      : { kind: 'retry', network: true, reason: 'unexpected response' };
  }

  const code = validate.error(data) ? data.error.code.slice(0, 64) : undefined;
  const reason = code ? `${status} ${code}` : String(status);
  if (status === 400) {
    return code === 'boat_archived' ? { kind: 'archived' } : { kind: 'rejected', reason };
  }
  // Only the API itself may invalidate the token, not something in between.
  if (status === 401 && code) return { kind: 'unauthorized' };
  if (status === 413) return { kind: 'too-large' };
  return {
    kind: 'retry',
    network: code === undefined,
    reason,
    retryAfterMs: parseRetryAfter(headers['retry-after'], serverTime ?? Date.now()),
  };
}

function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}
