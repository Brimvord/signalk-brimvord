'use strict';

// A small server that implements contracts/v1 and validates every request and
// response against the JSON Schemas. Anything that breaks the contract ends up
// in `violations`.

const http = require('node:http');
const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { check } = require('./contract');

const MAX_BODY_BYTES = 1_048_576;
const MAX_ITEMS = 5000;

class ContractServer {
  code = 'TEST-0001';
  token = `fake_token_for_tests_${'0'.repeat(20)}`;
  config = { v: 1, config_version: 1, interval_s: 10, signals: [], preview: { active: false } };
  violations = [];
  /** Every request: { method, path, status, bytes, gzip }. */
  requests = [];
  batches = [];
  /** Measurements by path, source and ts, as the real server identifies them. */
  measurements = new Map();
  positions = new Map();
  catalog = new Map();
  dropped = [];
  /** Every notification received, in order. */
  notifications = [];
  droppedNotifications = [];
  duplicates = 0;
  /** Called first for each request. May return { status, code, headers } to fail it. */
  intercept = () => undefined;

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}/agent`;
    return this;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  setConfig(changes) {
    this.config = { ...this.config, ...changes, config_version: this.config.config_version + 1 };
  }

  count(path, status) {
    return this.requests.filter((r) => r.path === path && (!status || r.status === status)).length;
  }

  async handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const gzip = req.headers['content-encoding'] === 'gzip';
    const body = gzip ? zlib.gunzipSync(raw) : raw;
    const path = req.url.replace(/^\/agent/, '');
    const route = { method: req.method, path, req, body };

    const reply = (await this.intercept(route)) ?? this.respond(route);
    if (reply.hangUp) {
      this.requests.push({ method: req.method, path, status: 0 });
      return req.socket.destroy();
    }
    const { status, headers = {} } = reply;
    this.requests.push({ method: req.method, path, status, bytes: raw.length, gzip });
    let data = reply.data;
    if (status >= 400) data = { error: { code: reply.code ?? 'error', message: 'Test error' } };
    if (data !== undefined) {
      const error = check(status >= 400 ? 'error' : reply.schema, data);
      if (error) this.violations.push(`response ${path}: ${error}`);
    }
    if (reply.raw !== undefined) return res.writeHead(status, headers).end(reply.raw);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(data === undefined ? undefined : JSON.stringify(data));
  }

  respond({ method, path, req, body }) {
    const route = `${method} ${path}`;
    if (route === 'POST /v1/pair') return this.pair(this.parse('pair.request', req, body));
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      return { status: 401, code: 'invalid_token' };
    }
    if (route === 'GET /v1/config') {
      const etag = `"${this.config.config_version}"`;
      if (req.headers['if-none-match'] === etag) return { status: 304, headers: { etag } };
      return { status: 200, schema: 'config.response', data: this.config, headers: { etag } };
    }
    if (body.length > MAX_BODY_BYTES) return { status: 413, code: 'too_large' };
    if (route === 'POST /v1/ingest') return this.ingest(this.parse('ingest.request', req, body));
    if (route === 'POST /v1/catalog') {
      return this.updateCatalog(this.parse('catalog.request', req, body));
    }
    if (route === 'POST /v1/notifications') {
      if (this.config.features?.notifications !== true) {
        this.violations.push('notifications without features.notifications');
      }
      return this.notify(this.parse('notifications.request', req, body));
    }
    this.violations.push(`unknown endpoint ${route}`);
    return { status: 404, code: 'not_found' };
  }

  parse(schema, req, body) {
    const data = JSON.parse(body.toString('utf8'));
    const error = check(schema, data);
    if (error) this.violations.push(`${schema}: ${error}`);
    if (req.headers['content-type'] !== 'application/json') {
      this.violations.push(`${schema}: wrong content type`);
    }
    return error ? null : data;
  }

  pair(request) {
    if (!request || request.code !== this.code) return { status: 400, code: 'invalid_code' };
    this.code = null;
    this.agent = request.agent;
    const data = { device_id: randomUUID(), token: this.token, api_version: 1 };
    return { status: 200, schema: 'pair.response', data };
  }

  ingest(request) {
    if (!request) return { status: 400, code: 'invalid_request' };
    const items = request.measurements.length + request.positions.length;
    if (items > MAX_ITEMS) return { status: 413, code: 'too_large' };
    this.batches.push({ ...request, receivedAt: Date.now() });
    if (request.dropped) this.dropped.push(request.dropped);
    let accepted = 0;
    const store = (map, key, value) => {
      if (map.has(key)) this.duplicates++;
      else accepted++;
      map.set(key, value);
    };
    for (const m of request.measurements) {
      store(this.measurements, `${m.path} ${m.source} ${m.ts}`, m);
    }
    for (const p of request.positions) store(this.positions, p.ts, p);
    const data = { accepted, duplicates: items - accepted, rejected: [] };
    return { status: 200, schema: 'ingest.response', data };
  }

  notify(request) {
    if (!request) return { status: 400, code: 'invalid_request' };
    this.notifications.push(...request.notifications);
    if (request.dropped) this.droppedNotifications.push(request.dropped);
    const data = { accepted: request.notifications.length, duplicates: 0, rejected: [] };
    return { status: 200, schema: 'notifications.response', data };
  }

  updateCatalog(request) {
    if (!request) return { status: 400, code: 'invalid_request' };
    for (const s of request.signals) this.catalog.set(`${s.path} ${s.source}`, s);
    const data = { updated: request.signals.length };
    return { status: 200, schema: 'catalog.response', data };
  }
}

module.exports = { ContractServer };
