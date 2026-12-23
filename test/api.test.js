'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ApiClient, parseApiUrl } = require('../dist/api');
const { DEFAULT_API_URL } = require('../dist/constants');
const validators = require('../dist/validators');
const { ContractServer } = require('./helpers/contract-server');

test('only https is accepted, except for localhost', () => {
  assert.equal(parseApiUrl(DEFAULT_API_URL), DEFAULT_API_URL);
  assert.equal(parseApiUrl(' https://example.com/agent/ '), 'https://example.com/agent');
  assert.equal(parseApiUrl('http://localhost:8080/agent'), 'http://localhost:8080/agent');
  assert.equal(parseApiUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  for (const bad of [
    'http://example.com',
    'http://localhost.example.com',
    'ftp://localhost',
    'https://user:pass@example.com',
    'https://example.com/?a=b',
    'example.com',
    '',
  ]) {
    assert.equal(parseApiUrl(bad), null, bad);
  }
});

async function request(reply) {
  const server = await new ContractServer().start();
  server.intercept = () => reply;
  const client = new ApiClient(server.url, 'test');
  const result = await client.request({
    method: 'GET',
    path: '/v1/config',
    response: validators.configResponse,
  });
  client.close();
  await server.stop();
  return result;
}

test('each status leads to the reaction in the contract', async () => {
  const kind = async (reply) => (await request(reply)).kind;
  assert.equal(await kind({ status: 304 }), 'unchanged');
  assert.equal(await kind({ status: 400, code: 'invalid_request' }), 'rejected');
  assert.equal(await kind({ status: 400, code: 'boat_archived' }), 'archived');
  assert.equal(await kind({ status: 401, code: 'token_revoked' }), 'unauthorized');
  assert.equal(await kind({ status: 413, code: 'too_large' }), 'too-large');
  assert.equal(await kind({ status: 429, code: 'rate_limited' }), 'retry');
  assert.equal(await kind({ status: 503, code: 'unavailable' }), 'retry');
  assert.equal(await kind({ hangUp: true }), 'retry');
});

test('answers that do not come from the API are treated as no contact', async () => {
  const login = '<html>Marina Wi-Fi login</html>';
  assert.deepEqual(await request({ status: 200, raw: login }), {
    kind: 'retry',
    network: true,
    reason: 'unexpected response',
  });
  const unauthorized = { status: 401, raw: login };
  assert.equal((await request(unauthorized)).kind, 'retry', 'the token is not given up');
  const redirect = { status: 302, headers: { location: 'https://example.com' }, raw: '' };
  assert.equal((await request(redirect)).kind, 'retry', 'the token never follows a redirect');
});

test('Retry-After is read as seconds and as a date', async () => {
  const seconds = await request({ status: 429, headers: { 'retry-after': '7' } });
  assert.equal(seconds.retryAfterMs, 7000);
  const date = new Date(Date.now() + 60_000).toUTCString();
  const { retryAfterMs } = await request({ status: 503, headers: { 'retry-after': date } });
  assert.ok(retryAfterMs > 55_000 && retryAfterMs <= 61_000, String(retryAfterMs));
});
