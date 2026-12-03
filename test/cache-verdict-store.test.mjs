// Tests for the Dec 2026 cache reliability pass (Claude msg 228 items
// 1-3, rescoped by the Nov 29 root-cause report):
//  - heartbeat (order per Claude msg 234, correcting msg 228 item 1):
//    auth comes first -- an unauthenticated invocation writes NO record
//    at all (a pre-auth start record could be forged by anyone calling
//    the endpoint); an authenticated invocation writes its start record
//    immediately after auth, before any other gate; every later gate
//    decision (run cap, ...) writes its own verdict; every exit path
//    writes an end record.
//  - verdict store: write-once records at
//    twize/verdicts/<YYYY-MM-DD>/<leg>/<runId>/<seq>-<kind>.json; the old
//    cache_verdicts.json is never written again.
//  - fanout time-budget deferral: a gate verdict naming the deferred
//    sections + a persisted remainder blob the next invocation reads.
//  - sweep mode (?sweep=1): retries sections/keys with a recorded
//    failure or a stale built_at under the builder's own freshness
//    checks, skips in-flight legs, marks heals catchUp (mode 'sweep'),
//    and owns 30-day retention under the verdict prefix only.
//
// The @vercel/blob import is redirected to the in-memory stub via
// test/stub-hooks.mjs; Anthropic is stubbed at the fetch layer, like the
// other cron-cache suites.
//
//   node --test test/cache-verdict-store.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CRON_SECRET = 'test-secret';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.VERCEL_GIT_COMMIT_SHA = 'test-commit-sha';

const cronCache = await import('../api/cron-cache.js');
const handler = cronCache.default;
const buildAllSections = cronCache.buildAllSections;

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
    return { status: 200, json: async () => JSON.parse(body), text: async () => body };
  }
  throw new Error('unexpected fetch: ' + u);
};

function reset(script) {
  globalThis.__blobState = { blobs: new Map(), delCalls: [] };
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
function stored(pathname) {
  const e = globalThis.__blobState.blobs.get(pathname);
  return e ? JSON.parse(e.body) : null;
}
function textResp(text) {
  // The builder rejects responses under 100 chars; keep every scripted
  // text comfortably over that floor.
  return {
    content: [{ type: 'text', text: text || 'Stubbed build output with specific, current, guest-ready content covering the requested topic in full detail for the test fixture.' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 200, server_tool_use: { web_search_requests: 1 } },
  };
}
// All verdict-store records, in write order, with their paths parsed.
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

// ---- heartbeat + gates ------------------------------------------------------

test('auth first (msg 234): an unauthenticated invocation writes NO verdict records at all', async () => {
  reset([]);
  const res = mockRes();
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 401);
  // No start, no gate-auth, no end: a pre-auth record could be forged by
  // anyone who can reach the endpoint, so an auth failure is a [SECURITY]
  // log line only and leaves the record store untouched.
  assert.deepEqual(allRecords(), [], 'an unauthenticated invocation must leave zero verdict records');
  assert.equal([...globalThis.__blobState.blobs.keys()].filter((p) => p.startsWith('twize/verdicts/')).length, 0);
  assert.equal(globalThis.__blobState.blobs.has('twize/cache_verdicts.json'), false, 'old verdict file never written');
});

test('run-cap abort writes a gate verdict carrying the count, and builds nothing', async () => {
  reset([]);
  const today = new Date().toISOString().slice(0, 10);
  seed('twize/daily_run_count_' + today + '.json', { count: 7, lastRun: new Date().toISOString() });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel' } }, res);
  assert.equal(res.statusCode, 429);
  assert.equal(anthropicRequests.length, 0, 'cap abort happens before any build');
  const gate = allRecords().find((r) => r.kind === 'gate-run-cap');
  assert.ok(gate, 'gate-run-cap record exists');
  assert.equal(gate.rec.count, 7);
  assert.equal(gate.rec.cap, 7);
  assert.equal(gate.rec.outcome, 'cap-abort');
  const end = allRecords().find((r) => r.kind === 'end');
  assert.equal(end.rec.outcome, 'cap-abort');
  assert.equal(end.rec.runCount, 7, 'end record carries the cap count the run saw');
  // Authenticated runs still write start before any gate verdict (msg 234
  // moves the heartbeat after auth, not after the gates).
  const kinds = allRecords().sort((a, b) => a.seq - b.seq).map((r) => r.kind);
  assert.deepEqual(kinds, ['start', 'gate-run-cap', 'end']);
});

test('verdict records are write-once shaped and a clean run closes with an end record', async () => {
  reset([textResp('Oogie Boogie Bash runs on select nights at Disney California Adventure through October, with separately ticketed entry and costume rules for guests.')]);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const recs = allRecords().sort((a, b) => a.seq - b.seq);
  assert.deepEqual(recs.map((r) => r.kind), ['start', 'section-events_intel', 'end']);
  const pathRe = /^twize\/verdicts\/\d{4}-\d{2}-\d{2}\/events_intel\/[^/]+\/\d{3}-[a-z0-9_-]+\.json$/;
  for (const r of recs) assert.match(r.pathname, pathRe, 'layout: ' + r.pathname);
  assert.equal(new Set(recs.map((r) => r.pathname)).size, recs.length, 'record paths are unique (write-once)');
  const verdict = recs[1].rec;
  assert.equal(verdict.type, 'verdict');
  assert.equal(verdict.outcome, 'ok');
  assert.equal(verdict.mode, 'primary');
  assert.equal(verdict.catchUp, false);
  assert.equal(verdict.runId, recs[0].runId);
  assert.equal(recs[2].rec.outcome, 'ok');
  assert.equal(globalThis.__blobState.blobs.has('twize/cache_verdicts.json'), false);
});

// ---- fanout deferral --------------------------------------------------------

test('fanout deferral: gate verdict names the deferred sections and the remainder persists for the next invocation', async () => {
  reset([]);
  const stale = new Date(Date.now() - 40 * 86400000).toISOString();
  const freshMeta = { built: true, length: 10, built_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86400000).toISOString() };
  const sections = {}, meta = {};
  for (const n of ['LAND_MAP', 'WAIT_PATTERNS', 'ROPE_DROP_STRATEGY', 'LIGHTNING_LANE_STRATEGY', 'DINING_TIMING', 'SHOW_AND_ENTERTAINMENT', 'FAMILY_AND_ACCESSIBILITY', 'PHOTO_AND_EXPERIENCE', 'PARK_HOP_STRATEGY', 'WEATHER_AND_COMFORT', 'PARK_SERVICES', 'CATALOG']) { sections[n] = 'x'; meta[n] = { ...freshMeta }; }
  for (const n of ['CROWD_FLOW', 'WALKING_ROUTES']) { sections[n] = 'old'; meta[n] = { built: true, length: 10, built_at: stale }; }
  seed('twize/park_intel_dl_stable.json', { sections, section_meta: meta });

  // Budget already exhausted: both stale sections defer, nothing builds.
  const r1 = await buildAllSections('park_intel_dl_stable', 'test-key', { timeBudgetMs: -1 });
  assert.equal(r1.built, 0);
  assert.ok(r1.remaining.includes('CROWD_FLOW') && r1.remaining.includes('WALKING_ROUTES'));
  const remainder = stored('twize/fanout_remainder_park_intel_dl_stable.json');
  assert.ok(remainder, 'remainder blob persisted');
  assert.deepEqual(new Set(remainder.sections), new Set(['CROWD_FLOW', 'WALKING_ROUTES']));
  const gate = allRecords().find((r) => r.kind === 'gate-deferral');
  assert.ok(gate, 'gate-deferral record exists');
  assert.deepEqual(new Set(gate.rec.deferred), new Set(['CROWD_FLOW', 'WALKING_ROUTES']));

  // Next invocation picks the remainder up, builds it, and clears the blob.
  anthropicScript = [textResp(), textResp()];
  const r2 = await buildAllSections('park_intel_dl_stable', 'test-key', {});
  assert.equal(r2.built, 2, JSON.stringify(r2));
  assert.deepEqual(r2.remaining, []);
  assert.equal(globalThis.__blobState.blobs.has('twize/fanout_remainder_park_intel_dl_stable.json'), false, 'remainder cleared once the fanout completes');
});

// ---- sweep ------------------------------------------------------------------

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
  seed('twize/dining_intel_dl.json', { data: 'Venue [DL, Land] RESV=walkup', venues: [{ name: 'Venue', park: 'DL' }], ts: now });
  seed('twize/park_hours_intel.json', { data: parkHoursMap(), ts: now });
  seed('twize/character_intel.json', { data: { characters: [1, 2, 3, 4, 5].map((i) => ({ name: 'Char ' + i, category: 'classic' })) }, ts: now });
  seed('twize/photo_ops.json', {
    data: { spots: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ name: 'Spot ' + i, shot: 'Stand here.', short: 'short phrase ' + i, sampleUrl: 'https://example.com/spot' + i + '.jpg' })) },
    ts: now,
  });
  if (o.eventsStale) seed('twize/events_intel.json', { data: 'month-old events', ts: now - 40 * 86400000 });
  else seed('twize/events_intel.json', { data: 'current events', ts: now });
  if (o.diningFail) {
    seed('twize/dining_intel.json', { data: 'current dining prose', ts: now });
    const today = new Date().toISOString().slice(0, 10);
    seed('twize/verdicts/' + today + '/dining_intel/earlier-run/001-section-dining_intel.json',
      { type: 'verdict', ts: new Date(now - 3600000).toISOString(), runId: 'earlier-run', leg: 'dining_intel', mode: 'primary', catchUp: false, key: 'dining_intel', section: null, via: 'legacy', outcome: 'fail', error: 'truncated (stop_reason=max_tokens)' });
  } else {
    seed('twize/dining_intel.json', { data: 'current dining prose', ts: now });
  }
  if (o.stableInFlight) {
    const today = new Date().toISOString().slice(0, 10);
    seed('twize/verdicts/' + today + '/park_intel_dl_stable/live-run/000-start.json',
      { type: 'start', ts: new Date(now).toISOString(), runId: 'live-run', leg: 'park_intel_dl_stable', mode: 'primary', key: 'park_intel_dl_stable' });
  }
}

test('sweep: skips an in-flight leg, heals stale + recorded-failure keys, marks heals as catch-up', async () => {
  reset([textResp('Fresh dining prose covering Disneyland Resort restaurants, reservation windows, mobile order notes, and seasonal menus in complete detail.'), textResp('2027-01-01 | DCA | Stub Event | 9:00 PM\n2027-01-02 | DL | Second Stub Event | fireworks at 9:30 PM, weather permitting')]);
  seedFreshWorld({ eventsStale: true, diningFail: true, stableInFlight: true });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const sweep = res.body.sweep;
  assert.deepEqual(sweep.skippedInFlight, ['park_intel_dl_stable'], 'in-flight leg skipped');
  assert.equal(sweep.fanout.park_intel_dl_dynamic.built, 0, 'fresh dynamic sections untouched');
  assert.equal(sweep.legacy.dining_intel.built, true, 'recorded failure retried despite a fresh blob');
  assert.equal(sweep.legacy.dining_intel.reason, 'recorded-fail');
  assert.equal(sweep.legacy.events_intel.built, true, 'stale key rebuilt');
  assert.equal(sweep.legacy.events_intel.reason, 'stale');
  assert.equal(sweep.legacy.park_intel.skipped, true);
  assert.equal(anthropicRequests.length, 2, 'exactly the two heals called the model');
  // The heals are recorded as catch-up, never as clean primary runs.
  const heals = allRecords().filter((r) => r.rec.type === 'verdict' && (r.rec.key === 'events_intel' || r.rec.key === 'dining_intel') && r.rec.outcome === 'ok');
  assert.equal(heals.length, 2);
  for (const h of heals) { assert.equal(h.rec.mode, 'sweep'); assert.equal(h.rec.catchUp, true); }
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.leg, 'sweep');
  const start = allRecords().find((r) => r.kind === 'start' && r.leg === 'sweep');
  assert.ok(start, 'the sweep run wrote its own start record');
  assert.equal(start.rec.mode, 'sweep');
});

test('sweep retention: only verdict records older than 30 days are deleted', async () => {
  reset([]);
  seedFreshWorld({});
  const day = 86400000;
  const d31 = new Date(Date.now() - 31 * day).toISOString().slice(0, 10);
  const d29 = new Date(Date.now() - 29 * day).toISOString().slice(0, 10);
  seed('twize/verdicts/' + d31 + '/sweep/old-run/000-start.json', { type: 'start', ts: d31 + 'T08:00:00.000Z' });
  seed('twize/verdicts/' + d29 + '/sweep/recent-run/000-start.json', { type: 'start', ts: d29 + 'T08:00:00.000Z' });
  seed('twize/cache_verdicts.json', [{ ts: '2026-11-01T00:00:00.000Z', outcome: 'ok' }]);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.sweep.retentionDeleted, 1);
  assert.equal(globalThis.__blobState.blobs.has('twize/verdicts/' + d31 + '/sweep/old-run/000-start.json'), false, '31-day record deleted');
  assert.equal(globalThis.__blobState.blobs.has('twize/verdicts/' + d29 + '/sweep/recent-run/000-start.json'), true, '29-day record kept');
  assert.equal(globalThis.__blobState.blobs.has('twize/cache_verdicts.json'), true, 'frozen old verdict file is outside the verdict prefix and untouched');
  assert.equal(anthropicRequests.length, 0, 'an all-fresh world builds nothing');
});
