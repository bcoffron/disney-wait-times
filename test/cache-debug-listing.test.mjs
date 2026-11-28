// Tests for the api/cache.js debug-listing removal (security hotfix,
// Claude msg 228 ruling + Beau's go, Nov 27, 2026).
//
// The exposure under test: api/cache.js opened its handler with an
// unauthenticated debug branch -- GET ?debug=1 returned list({prefix:
// 'twize/'}) as {path, size} pairs, before key validation, with no
// auth check. Trip and registry blobs are public files whose only
// protection is an unguessable (salted) path; the branch handed out
// every path, including the registry's, and a trip code is the
// credential. The ruling: remove the branch entirely (do not gate
// it), and add a gate check so no endpoint returns a blob listing
// without auth again.
//
// Two layers:
//  1. Behavioral: the real handler runs end to end against a stubbed
//     @vercel/blob store that CONTAINS salted-looking trip/registry
//     entries; ?debug=1 must behave like any other keyless/invalid
//     request and must never disclose a stored pathname.
//  2. Static class check: no api/*.js handler source may read a
//     `debug` query param, and none may return a `blobs` listing in
//     a JSON response.
//
// Run with Node's built-in runner (no new dependencies):
//   node --test test/cache-debug-listing.test.mjs
import { register } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';

const blobStubSrc = [
  'const STORE = [',
  "  { pathname: 'twize/park_hours_intel.json', size: 1317, uploadedAt: '2026-11-22T03:00:00.000Z', url: 'https://blob.test/twize/park_hours_intel.json', downloadUrl: 'https://blob.test/twize/park_hours_intel.json' },",
  "  { pathname: 'twize/SALTSENTINEL/trip_registry.json', size: 999, uploadedAt: '2026-11-20T00:00:00.000Z', url: 'https://blob.test/twize/SALTSENTINEL/trip_registry.json', downloadUrl: 'https://blob.test/twize/SALTSENTINEL/trip_registry.json' },",
  "  { pathname: 'twize/SALTSENTINEL/trips/TEST01.json', size: 555, uploadedAt: '2026-11-20T00:00:00.000Z', url: 'https://blob.test/twize/SALTSENTINEL/trips/TEST01.json', downloadUrl: 'https://blob.test/twize/SALTSENTINEL/trips/TEST01.json' },",
  '];',
  'export async function list(opts) {',
  "  const prefix = (opts && opts.prefix) || '';",
  '  return { blobs: STORE.filter(b => b.pathname.startsWith(prefix)) };',
  '}',
  'export async function put() { return {}; }',
  'export async function del() {}',
].join('\n');

const hooksSrc = [
  'let stubs = {};',
  'export async function initialize(data) { stubs = data; }',
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier === '@vercel/blob') {",
  '    return { url: stubs.blob, shortCircuit: true };',
  '  }',
  '  return nextResolve(specifier, context);',
  '}',
].join('\n');

register('data:text/javascript,' + encodeURIComponent(hooksSrc), {
  data: { blob: 'data:text/javascript,' + encodeURIComponent(blobStubSrc) },
});

// The handler's normal GET path downloads the matched blob via fetch;
// serve the legacy-format cache payload for any blob.test URL.
globalThis.fetch = async () => ({
  ok: true,
  text: async () => JSON.stringify({ data: { probe: 'ok' }, ts: '2026-11-27T00:00:00.000Z' }),
  json: async () => ({ data: { probe: 'ok' }, ts: '2026-11-27T00:00:00.000Z' }),
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: handler } = await import('../api/cache.js');

function mockRes() {
  return {
    code: null, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    status(c) { this.code = c; return this; },
    json(b) { if (this.code === null) this.code = 200; this.body = b; return this; },
    end() { return this; },
  };
}
function getReq(query) {
  return { method: 'GET', query, headers: {} };
}

// ---------- behavioral: the debug branch is gone ----------

test('GET ?debug=1 with no key is a plain 400 Invalid key, never a listing', async () => {
  const res = mockRes();
  await handler(getReq({ debug: '1' }), res);
  assert.equal(res.code, 400);
  assert.deepEqual(res.body, { error: 'Invalid key' });
  assert.ok(!('blobs' in res.body), 'response must not carry a blobs listing');
});

test('GET ?debug=1 discloses no stored pathname (salted trip/registry paths stay hidden)', async () => {
  const res = mockRes();
  await handler(getReq({ debug: '1' }), res);
  const text = JSON.stringify(res.body);
  assert.ok(!text.includes('SALTSENTINEL'), 'salted path sentinel leaked');
  assert.ok(!text.includes('trip_registry'), 'registry pathname leaked');
  assert.ok(!text.includes('pathname'), 'response mentions pathnames');
});

test('GET ?debug=1&key=<valid> is inert: the normal keyed read answers, not a listing', async () => {
  const res = mockRes();
  await handler(getReq({ debug: '1', key: 'park_hours_intel' }), res);
  assert.equal(res.code, 200);
  assert.equal(res.body.hit, true);
  assert.deepEqual(res.body.data, { probe: 'ok' });
  assert.ok(!('blobs' in res.body), 'response must not carry a blobs listing');
});

test('normal keyed read still works (regression)', async () => {
  const res = mockRes();
  await handler(getReq({ key: 'park_hours_intel' }), res);
  assert.equal(res.code, 200);
  assert.equal(res.body.hit, true);
  assert.deepEqual(res.body.data, { probe: 'ok' });
  assert.equal(res.body.ts, '2026-11-27T00:00:00.000Z');
});

test('unknown key is still 400 (regression)', async () => {
  const res = mockRes();
  await handler(getReq({ key: 'not_a_key' }), res);
  assert.equal(res.code, 400);
  assert.deepEqual(res.body, { error: 'Invalid key' });
});

// ---------- static class check across every api handler ----------

const apiDir = new URL('../api/', import.meta.url);
const handlerFiles = readdirSync(apiDir).filter(f => f.endsWith('.js'));

test('no api handler reads a `debug` query param', () => {
  const offenders = handlerFiles.filter(f =>
    /req\.query\.debug|\.query\.debug\b|searchParams\.get\(\s*['"]debug['"]\s*\)/.test(
      readFileSync(new URL(f, apiDir), 'utf8')));
  assert.deepEqual(offenders, [], 'handlers with a debug query param: ' + offenders.join(', '));
});

test('no api handler returns a `blobs` listing in a JSON response', () => {
  const offenders = handlerFiles.filter(f =>
    /\.json\(\s*\{\s*blobs\b/.test(readFileSync(new URL(f, apiDir), 'utf8')));
  assert.deepEqual(offenders, [], 'handlers returning a blobs listing: ' + offenders.join(', '));
});
