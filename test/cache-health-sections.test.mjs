// test/cache-health-sections.test.mjs
//
// Pins the Dec 19, 2026 ruling (Claude reply to msg 289): cache-health's
// checked section lists are DERIVED from the builder's prompt maps via
// cron-cache's builderSectionNames -- never hand-copied. The hand-copied
// list this replaces silently missed PARK_SERVICES (stable) and
// DINING_CLOSURES (dynamic): both were built but never health-checked,
// so a missing/broken build of either would have reported "healthy".
//
// Cases:
//  1. The lists cache-health exports ARE the builder's lists for the two
//     DL sectioned keys (deep equality with builderSectionNames).
//  2. The two sections the copied list missed are checked now.
//  3. End to end through the handler: a stable blob missing PARK_SERVICES
//     (and only it) is reported missing with status "degraded"; same for
//     a dynamic blob missing DINING_CLOSURES; a complete pair of blobs
//     reports "healthy".
//
// Fail-before: on the pre-fix code the suite fails outright -- the
// builder exported no section-list derivation and cache-health exported
// no lists; its hand-copied list also lacked both sections, so the
// handler could never report either one missing.
//
// The @vercel/blob import is redirected to the in-memory stub via
// test/stub-hooks.mjs; blob downloads are served from the stub store at
// the fetch layer.
//
//   node --test test/cache-health-sections.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CRON_SECRET = 'test-secret';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.VERCEL_GIT_COMMIT_SHA = 'test-commit-sha';

const cronCache = await import('../api/cron-cache.js');
const health = await import('../api/cache-health.js');
const blobStub = await import('./stubs/vercel-blob.mjs');

const builderSectionNames = cronCache.builderSectionNames;
const handler = health.default;

// ---- fetch stub: serve stub-store blob bodies -------------------------
globalThis.fetch = async function (url) {
  const u = String(url);
  if (u.startsWith('https://blob.test/')) {
    const pathname = u.slice('https://blob.test/'.length);
    const entry = globalThis.__blobState && globalThis.__blobState.blobs.get(pathname);
    if (!entry) return { ok: false, status: 404, json: async () => { throw new Error('no such blob'); } };
    return { ok: true, status: 200, json: async () => JSON.parse(entry.body) };
  }
  throw new Error('cache-health-sections test: unexpected fetch ' + u);
};

function resetStore() {
  globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [] };
}

async function seedBlob(pathname, sectionNames) {
  const sections = {};
  for (const n of sectionNames) sections[n] = 'content for ' + n;
  const envelope = {
    built_at: new Date().toISOString(),
    park: 'Disneyland',
    sections,
    section_meta: {},
  };
  await blobStub.put(pathname, JSON.stringify({ data: envelope, ts: Date.now() }));
}

function mockRes() {
  return {
    headers: {},
    statusCode: null,
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    end() { return this; },
  };
}

async function runHealth() {
  const res = mockRes();
  await handler({ method: 'GET', query: {} }, res);
  assert.equal(res.statusCode, 200);
  return res.body;
}

const STABLE_ALL = builderSectionNames('park_intel_dl_stable');
const DYNAMIC_ALL = builderSectionNames('park_intel_dl_dynamic');

test('cache-health checks exactly the builder section lists', () => {
  assert.equal(typeof builderSectionNames, 'function');
  assert.deepEqual(health.STABLE_SECTIONS, STABLE_ALL);
  assert.deepEqual(health.DYNAMIC_SECTIONS, DYNAMIC_ALL);
});

test('the sections the hand-copied list missed are checked now', () => {
  assert.ok(health.STABLE_SECTIONS.includes('PARK_SERVICES'),
    'PARK_SERVICES is built by the stable fanout and must be health-checked');
  assert.ok(health.DYNAMIC_SECTIONS.includes('DINING_CLOSURES'),
    'DINING_CLOSURES is built by the dynamic fanout and must be health-checked');
});

test('handler flags a stable blob missing only PARK_SERVICES', async () => {
  resetStore();
  await seedBlob('twize/park_intel_dl_stable.json', STABLE_ALL.filter((n) => n !== 'PARK_SERVICES'));
  await seedBlob('twize/park_intel_dl_dynamic.json', DYNAMIC_ALL);
  const report = await runHealth();
  assert.deepEqual(report.stable.sectionsMissing, ['PARK_SERVICES']);
  assert.deepEqual(report.dynamic.sectionsMissing, []);
  assert.equal(report.status, 'degraded');
});

test('handler flags a dynamic blob missing only DINING_CLOSURES', async () => {
  resetStore();
  await seedBlob('twize/park_intel_dl_stable.json', STABLE_ALL);
  await seedBlob('twize/park_intel_dl_dynamic.json', DYNAMIC_ALL.filter((n) => n !== 'DINING_CLOSURES'));
  const report = await runHealth();
  assert.deepEqual(report.stable.sectionsMissing, []);
  assert.deepEqual(report.dynamic.sectionsMissing, ['DINING_CLOSURES']);
  assert.equal(report.status, 'degraded');
});

test('handler reports healthy when both blobs carry every builder section', async () => {
  resetStore();
  await seedBlob('twize/park_intel_dl_stable.json', STABLE_ALL);
  await seedBlob('twize/park_intel_dl_dynamic.json', DYNAMIC_ALL);
  const report = await runHealth();
  assert.equal(report.stable.totalSections, STABLE_ALL.length);
  assert.equal(report.dynamic.totalSections, DYNAMIC_ALL.length);
  assert.equal(report.status, 'healthy');
});
