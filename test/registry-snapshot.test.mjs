// Tests for the registry recovery snapshot (Dec 10, 2026, Claude
// msg 243): PR #186 made a MISSING registry refuse recreation while
// trip blobs exist, which keeps recovery possible -- this pass gives
// recovery a source. The daily sweep (api/cron-cache.js runSweep)
// reads the registry through the guarded read path
// (api/lib/registry.js readRegistryState) and, when it is FOUND,
// writes its exact content to the snapshot key (a sibling of the
// registry key in api/lib/salt-paths.js). Restore is a single copy
// back. The pins:
//   (a) FOUND registry -> a snapshot whose content equals the registry
//       content byte for byte, at the salted snapshot key, recorded
//       in the sweep summary;
//   (b) MISSING registry -> NO snapshot write, and the sweep summary
//       records the anomaly (a missing registry at sweep time is the
//       signal the watchdog exists to surface);
//   (c) UNREADABLE registry -> same as (b);
//   (d) snapshot write failure -> the sweep still completes its other
//       work and records the failure in the summary (loud in the
//       record, not fatal to the sweep).
//
// The @vercel/blob import is redirected to the in-memory stub via
// test/stub-hooks.mjs; Anthropic is stubbed at the fetch layer, like
// the other cron-cache suites.
//
//   node --test test/registry-snapshot.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CRON_SECRET = 'test-secret';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.VERCEL_GIT_COMMIT_SHA = 'test-commit-sha';
process.env.BLOB_PATH_SALT = 'snapshot-test-salt';

const SALT = 'snapshot-test-salt';
const REG_KEY = 'twize/' + SALT + '/trip_registry.json';
const SNAP_KEY = 'twize/' + SALT + '/trip_registry.snapshot.json';

const cronCache = await import('../api/cron-cache.js');
const handler = cronCache.default;

// ---- fetch stub -----------------------------------------------------------
let anthropicScript = [];
let anthropicRequests = [];

globalThis.fetch = async function (url, opts) {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
    anthropicRequests.push(JSON.parse(opts.body));
    const r = anthropicScript.shift();
    if (!r) throw new Error('no scripted Anthropic response left');
    return { status: 200, json: async () => r };
  }
  if (u.startsWith('https://blob.test/')) {
    const p = u.slice('https://blob.test/'.length);
    const entry = globalThis.__blobState && globalThis.__blobState.blobs.get(p);
    const body = entry && entry.body != null ? entry.body : (entry && entry.json != null ? JSON.stringify(entry.json) : '{}');
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  }
  throw new Error('unexpected fetch: ' + u);
};

function reset(script) {
  globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [], putFaults: new Map() };
  anthropicScript = (script || []).slice();
  anthropicRequests = [];
}
function mockRes() {
  return {
    headers: {}, statusCode: null, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    end() { return this; },
  };
}
function seed(pathname, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  globalThis.__blobState.blobs.set(pathname, {
    pathname, url: 'https://blob.test/' + pathname, downloadUrl: 'https://blob.test/' + pathname,
    size: body.length, body, uploadedAt: new Date().toISOString(),
  });
}
function rawBody(pathname) {
  const e = globalThis.__blobState.blobs.get(pathname);
  return e ? e.body : null;
}
function textResp(text) {
  return {
    content: [{ type: 'text', text: text || 'Stubbed build output with specific, current, guest-ready content covering the requested topic in full detail for the test fixture.' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 200, server_tool_use: { web_search_requests: 1 } },
  };
}
function allRecords() {
  const out = [];
  for (const [pathname, e] of globalThis.__blobState.blobs) {
    if (!pathname.startsWith('twize/verdicts/')) continue;
    const parts = pathname.split('/');
    const m = parts[5] && parts[5].match(/^(\d+)-(.+)\.json$/);
    out.push({ pathname, date: parts[2], leg: parts[3], runId: parts[4], seq: m ? Number(m[1]) : -1, kind: m ? m[2] : null, rec: JSON.parse(e.body) });
  }
  return out;
}
const AUTH = { authorization: 'Bearer test-secret' };

// An all-fresh cache world (the cache-verdict-store pattern): the sweep
// has nothing to rebuild, so any model call or build failure in these
// tests belongs to the snapshot step alone.
function parkHoursMap() {
  const map = {};
  for (let i = 0; i < 14; i++) {
    const ymd = new Date(Date.now() + i * 86400000).toISOString().slice(0, 10);
    map[ymd] = { dl: { open: '08:00', close: '23:00' }, dca: { open: '08:00', close: '22:00' } };
  }
  return map;
}
function seedFreshWorld(opts) {
  const o = opts || {};
  const now = Date.now();
  const freshMeta = { built: true, length: 10, built_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 86400000).toISOString() };
  const dSections = {}, dMeta = {};
  for (const n of ['CURRENT_CLOSURES', 'CLOSURES', 'DINING_CLOSURES', 'SPECIAL_EVENTS', 'CURRENT_LL_PRICING', 'TRIP_CONTEXT']) { dSections[n] = 'x'; dMeta[n] = { ...freshMeta }; }
  seed('twize/park_intel_dl_dynamic.json', { sections: dSections, section_meta: dMeta });
  const sSections = {}, sMeta = {};
  for (const n of ['LAND_MAP', 'WAIT_PATTERNS', 'CROWD_FLOW', 'ROPE_DROP_STRATEGY', 'LIGHTNING_LANE_STRATEGY', 'WALKING_ROUTES', 'DINING_TIMING', 'SHOW_AND_ENTERTAINMENT', 'FAMILY_AND_ACCESSIBILITY', 'PHOTO_AND_EXPERIENCE', 'PARK_HOP_STRATEGY', 'WEATHER_AND_COMFORT', 'PARK_SERVICES', 'CATALOG']) { sSections[n] = 'x'; sMeta[n] = { ...freshMeta }; }
  seed('twize/park_intel_dl_stable.json', { sections: sSections, section_meta: sMeta });
  seed('twize/park_intel.json', { data: 'current park intel prose', ts: now });
  seed('twize/dining_intel.json', { data: 'current dining prose', ts: now });
  seed('twize/dining_intel_dl.json', { data: 'Venue [DL, Land] RESV=walkup', venues: [{ name: 'Venue', park: 'DL' }], ts: now });
  seed('twize/park_hours_intel.json', { data: parkHoursMap(), ts: now });
  seed('twize/character_intel.json', { data: { characters: [1, 2, 3, 4, 5].map((i) => ({ name: 'Char ' + i, category: 'classic' })) }, ts: now });
  seed('twize/photo_ops.json', {
    data: { spots: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ name: 'Spot ' + i, shot: 'Stand here.', short: 'short phrase ' + i, sampleUrl: 'https://example.com/spot' + i + '.jpg' })) },
    ts: now,
  });
  if (o.eventsStale) seed('twize/events_intel.json', { data: 'month-old events', ts: now - 40 * 86400000 });
  else seed('twize/events_intel.json', { data: 'current events', ts: now });
  if (o.oldVerdict) {
    const d31 = new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10);
    seed('twize/verdicts/' + d31 + '/sweep/old-run/000-start.json', { type: 'start', ts: d31 + 'T08:00:00.000Z' });
  }
}

// The registry content is deliberately NOT canonical JSON (pretty
// printed, spaces inside objects): the snapshot must carry the exact
// bytes, not a re-serialization of the parsed registry.
const REGISTRY_TEXT = '{\n  "SNAP01": { "tripId": "snap-trip-1", "role": "admin", "status": "active", "guestCode": "SNAP01-G" },\n  "SNAP01-G": { "tripId": "snap-trip-1", "role": "guest", "status": "active", "leaderCode": "SNAP01", "pairedAt": "2026-01-01T00:00:00.000Z" }\n}';

test('(a) sweep snapshots a FOUND registry byte-for-byte at the salted snapshot key', async () => {
  reset([]);
  seedFreshWorld({});
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(anthropicRequests.length, 0, 'an all-fresh world builds nothing');
  assert.equal(rawBody(SNAP_KEY), REGISTRY_TEXT, 'snapshot content equals the registry content exactly');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  assert.equal(res.body.sweep.registrySnapshot.codes, 2);
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'written');
  assert.equal(summary.rec.outcome, 'ok');
});

test('(b) sweep with a MISSING registry writes no snapshot and records the anomaly', async () => {
  reset([]);
  seedFreshWorld({ oldVerdict: true });
  // No registry seeded anywhere: at sweep time the registry is MISSING.
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(rawBody(SNAP_KEY), null, 'an absence is never snapshotted');
  assert.equal(globalThis.__blobState.putCalls.includes(SNAP_KEY), false, 'no snapshot put attempted');
  assert.equal(res.body.sweep.registrySnapshot.status, 'missing');
  // The anomaly is loud: it lands in the sweep's failures, so the run
  // closes as a failure and the watchdog sees it.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.ok(res.body.sweep.failures.some((f) => f.key === 'registry_snapshot'), 'failure entry names the snapshot step');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'missing');
  assert.equal(summary.rec.outcome, 'fail');
  // The rest of the sweep still ran: retention deleted the old record.
  assert.equal(res.body.sweep.retentionDeleted, 1);
});

test('(c) sweep with an UNREADABLE registry writes no snapshot and records the anomaly', async () => {
  reset([]);
  seedFreshWorld({});
  seed(REG_KEY, '{not json');
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(rawBody(SNAP_KEY), null, 'an unreadable registry is never snapshotted');
  assert.equal(globalThis.__blobState.putCalls.includes(SNAP_KEY), false, 'no snapshot put attempted');
  assert.equal(res.body.sweep.registrySnapshot.status, 'unreadable');
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.ok(res.body.sweep.failures.some((f) => f.key === 'registry_snapshot'), 'failure entry names the snapshot step');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'unreadable');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(d) a failed snapshot write is recorded but the sweep completes its other work', async () => {
  reset([textResp('2027-01-01 | DCA | Stub Event | 9:00 PM\n2027-01-02 | DL | Second Stub Event | fireworks at 9:30 PM, weather permitting')]);
  seedFreshWorld({ eventsStale: true, oldVerdict: true });
  seed(REG_KEY, REGISTRY_TEXT);
  globalThis.__blobState.putFaults.set(SNAP_KEY, new Error('snapshot put boom'));
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rawBody(SNAP_KEY), null, 'the failed write stored nothing');
  assert.equal(res.body.sweep.registrySnapshot.status, 'write-failed');
  assert.match(res.body.sweep.registrySnapshot.error, /snapshot put boom/);
  assert.deepEqual(res.body.sweep.failures, [], 'a snapshot write failure is not a sweep failure');
  // The sweep's other work completed around the failure: retention ran
  // and the stale legacy key was healed.
  assert.equal(res.body.sweep.retentionDeleted, 1);
  assert.equal(res.body.sweep.legacy.events_intel.built, true, 'stale key still healed');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'write-failed');
  assert.equal(summary.rec.outcome, 'ok');
});
