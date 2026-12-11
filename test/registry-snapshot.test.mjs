// Tests for the registry recovery snapshots (Dec 10, 2026, Claude
// msg 243; dated generations per Claude msg 245): PR #186 made a
// MISSING registry refuse recreation while trip blobs exist, which
// keeps recovery possible -- this pass gives recovery a source, and
// the follow-up keeps that source from being a single thin file. The
// daily sweep (api/cron-cache.js runSweep) reads the registry through
// the guarded read path (api/lib/registry.js readRegistryState) and,
// when it is FOUND, writes its exact content to a DATED snapshot --
// trip_registry.snapshot.<YYYY-MM-DD>.json, a sibling of the registry
// key in api/lib/salt-paths.js, dated by the sweep run's UTC date.
// The sweep keeps the newest 7 dated generations and removes the
// legacy undated snapshot key (#188) once a dated generation exists.
// Restore is a single copy of the newest dated generation back to
// the registry key. The pins:
//   (a) FOUND registry -> a dated snapshot whose content equals the
//       registry content byte for byte, at the salted dated key,
//       recorded in the sweep summary; the undated key is NOT used;
//   (b) MISSING registry -> NO snapshot write of any kind, and the
//       sweep summary records the anomaly (a missing registry at
//       sweep time is the signal the watchdog exists to surface);
//   (c) UNREADABLE registry -> same as (b);
//   (d) snapshot write failure -> the sweep still completes its other
//       work and records the failure in the summary AND in the
//       failures array (see the write + prune alerts note below);
//   (e) two generations on different dates coexist, each holding its
//       own day's registry content;
//   (f) eight generations prune to the newest 7;
//   (g) the legacy undated key is deleted in the run that first
//       writes a dated generation;
//   (h) a code-count DROP versus the newest prior generation is
//       recorded as an anomaly (summary + failures, the watchdog
//       channel) with both counts -- and the snapshot still writes
//       and the sweep's other work still completes (alert only);
//   (i) equal or increased code counts record no anomaly (both
//       counts are still recorded);
//   (j) RESTORE PROOF: seed -> sweep -> delete the registry ->
//       restore from the newest dated generation by the documented
//       steps -> the codes resolve through the guarded read.
//
// Comparison state (Dec 11, 2026, Claude msg 255 follow-up): the
// summary's registrySnapshot entry also carries an explicit
// `comparison` object on every run that reaches the comparison, so
// "no prior generation existed" is never indistinguishable in the
// record from "compared, no drop" -- a sweep that silently never
// finds the previous generation would otherwise look healthy every
// day and the drop alert could never fire. Outcomes:
// 'no-prior-generation' (priorDate/priorCodes null), 'no-drop',
// 'drop', 'prior-unparseable'. The pins: (a) first generation ->
// 'no-prior-generation' with null prior fields; (e)/(i) a compared
// run -> 'no-drop' with priorDate, priorCodes and codes all present
// and correct; (h) the drop case -> 'drop' with both counts (the
// failures-entry pin stays); (k) an unparseable prior generation ->
// 'prior-unparseable' (and the #190 summary note stays alongside).
//
// Comparison alerts (Dec 11, 2026, Claude msg 257 follow-up): the
// comparison object fixed the conflation in the summary record, but
// the three can't-compare paths still left the failures array --
// where the watchdog alerts from -- empty, the same as a compared
// no-drop. Each can't-compare case now ALSO posts a registry_snapshot
// entry to the failures array, carrying an `outcome` field naming the
// case ('no-prior-generation', 'prior-unparseable',
// 'family-list-error'), exactly like the drop entry: alert only (the
// snapshot still writes, the sweep's work still completes), and the
// run closes as a failure so the watchdog surfaces it. The no-prior
// case alerts EVERY time: a missing prior was legitimate exactly once
// (the family's first generation, Dec 11, 2026); any later no-prior
// means the family is gone or the listing is silently empty, and the
// code cannot tell a legitimate first generation from a vanished
// family -- that ambiguity is what the alert is for. The clean cases
// stay silent: 'no-drop' posts NO failures entry (case (i)), and the
// drop entry is byte-for-byte the one it has always posted (case
// (h)). The pins: (a) no-prior -> failures entry naming
// 'no-prior-generation', snapshot written; (k) unparseable prior ->
// failures entry naming 'prior-unparseable', snapshot written; (l)
// family listing throws -> failures entry naming 'family-list-error',
// familyListError still in the summary, no comparison object, and the
// snapshot still writes (the listing fault never reached the write).
//
// Write + prune alerts (Dec 11, 2026, Claude msg 259 follow-up): the
// two remaining summary-only snapshot faults join the failures
// channel with the same treatment. A snapshot WRITE failure was the
// most important silent fault on this path -- one failed write means
// that day has no backup, and repeated failures mean the generations
// stop tracking the registry while every run still reports ok. It
// now ALSO posts a registry_snapshot entry with outcome
// 'write-failed' (the summary's status/error recording is unchanged);
// case (d)'s old summary-only assertion -- failures empty, run ok --
// encoded exactly the silent behavior being removed and now expects
// the entry and the failure close. A PRUNE failure (retention: the
// family listing for retention throws, or a generation delete fails)
// is recorded in the summary as pruneError -- per-delete failures
// were previously swallowed best-effort and recorded nowhere -- and
// now ALSO posts an entry with outcome 'prune-failed'; pruneError
// stays in the summary. The pins: (d) write failure -> entry naming
// 'write-failed', other work completed, and pruning never ran (a
// write failure returns before retention, so no prune entry can
// co-post -- the actual behavior, pinned as-is); (m) a generation
// delete fails -> entry naming 'prune-failed', pruneError in the
// summary, the new generation written, the un-deleted generation
// still present, other work completed; (l) the listing fault hits
// retention too, so its pruneError now posts the 'prune-failed'
// entry alongside 'family-list-error' (both faults post; neither is
// deduped behind the other). The legacy undated key's delete failure
// keeps its own summary field (legacySnapshotError) and does not
// post -- it is neither the write fault nor the pruneError path.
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

function daysAgoYmd(n) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }
function datedKey(ymd) { return 'twize/' + SALT + '/trip_registry.snapshot.' + ymd + '.json'; }
const TODAY = daysAgoYmd(0);
const DATED_KEY = datedKey(TODAY);
const DATED_NAME_RE = /trip_registry\.snapshot\.\d{4}-\d{2}-\d{2}\.json$/;

const cronCache = await import('../api/cron-cache.js');
const handler = cronCache.default;
const { readRegistryState } = await import('../api/lib/registry.js');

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
  globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [], putFaults: new Map(), listFaults: new Map(), delFaults: new Map() };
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
function datedKeysPresent() {
  return [...globalThis.__blobState.blobs.keys()].filter((p) => DATED_NAME_RE.test(p)).sort();
}
function snapshotPutCalls() {
  return globalThis.__blobState.putCalls.filter((p) => p.includes('trip_registry.snapshot'));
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
const REGISTRY_TEXT_1CODE = '{\n  "SNAP01": { "tripId": "snap-trip-1", "role": "admin", "status": "active", "guestCode": "SNAP01-G" }\n}';
const REGISTRY_TEXT_3CODES = '{\n  "SNAP01": { "tripId": "snap-trip-1", "role": "admin", "status": "active", "guestCode": "SNAP01-G" },\n  "SNAP01-G": { "tripId": "snap-trip-1", "role": "guest", "status": "active", "leaderCode": "SNAP01", "pairedAt": "2026-01-01T00:00:00.000Z" },\n  "SNAP02": { "tripId": "snap-trip-2", "role": "admin", "status": "active", "guestCode": "SNAP02-G" }\n}';
const REGISTRY_TEXT_ALT2 = '{\n  "SNAP01": { "tripId": "snap-trip-1", "role": "admin", "status": "active", "guestCode": "SNAP01-G" },\n  "SNAP01-G": { "tripId": "snap-trip-1", "role": "guest", "status": "active", "leaderCode": "SNAP01", "pairedAt": "2026-02-02T00:00:00.000Z" }\n}';

test('(a) sweep snapshots a FOUND registry byte-for-byte at the salted DATED snapshot key', async () => {
  reset([]);
  seedFreshWorld({});
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // The no-prior alert (below) closes the run as a failure, exactly
  // like the drop and MISSING entries do -- the snapshot itself
  // written fine and every other sweep step completed.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.equal(anthropicRequests.length, 0, 'an all-fresh world builds nothing');
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'dated snapshot content equals the registry content exactly');
  assert.equal(rawBody(SNAP_KEY), null, 'the legacy undated key is never written');
  assert.equal(snapshotPutCalls().includes(SNAP_KEY), false, 'no put to the undated key');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  assert.equal(res.body.sweep.registrySnapshot.codes, 2);
  assert.equal(res.body.sweep.registrySnapshot.date, TODAY);
  // First generation ever: the comparison ran and found nothing to
  // compare against -- recorded explicitly, never silently absent.
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'no-prior-generation', priorDate: null, priorCodes: null, codes: 2,
  });
  // ...and the can't-compare case ALSO alerts where the watchdog
  // looks: a registry_snapshot entry in the failures array naming the
  // case. A missing prior was legitimate exactly once (the family's
  // first generation); the code cannot tell that from a vanished
  // family, so it alerts every time.
  const noPrior = res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot');
  assert.equal(noPrior.length, 1, 'exactly one snapshot failures entry');
  assert.equal(noPrior[0].outcome, 'no-prior-generation', 'the entry names the case');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'written');
  assert.deepEqual(summary.rec.registrySnapshot.comparison, {
    outcome: 'no-prior-generation', priorDate: null, priorCodes: null, codes: 2,
  });
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'no-prior-generation'), 'the stored record carries the alert too');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(b) sweep with a MISSING registry writes no snapshot and records the anomaly', async () => {
  reset([]);
  seedFreshWorld({ oldVerdict: true });
  // No registry seeded anywhere: at sweep time the registry is MISSING.
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(rawBody(DATED_KEY), null, 'an absence is never snapshotted');
  assert.equal(rawBody(SNAP_KEY), null, 'an absence is never snapshotted');
  assert.deepEqual(snapshotPutCalls(), [], 'no snapshot put of any kind attempted');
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
  assert.equal(rawBody(DATED_KEY), null, 'an unreadable registry is never snapshotted');
  assert.equal(rawBody(SNAP_KEY), null, 'an unreadable registry is never snapshotted');
  assert.deepEqual(snapshotPutCalls(), [], 'no snapshot put of any kind attempted');
  assert.equal(res.body.sweep.registrySnapshot.status, 'unreadable');
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.ok(res.body.sweep.failures.some((f) => f.key === 'registry_snapshot'), 'failure entry names the snapshot step');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'unreadable');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(d) a failed snapshot write alerts in the failures array but the sweep completes its other work', async () => {
  reset([textResp('2027-01-01 | DCA | Stub Event | 9:00 PM\n2027-01-02 | DL | Second Stub Event | fireworks at 9:30 PM, weather permitting')]);
  seedFreshWorld({ eventsStale: true, oldVerdict: true });
  // A prior generation is seeded so the comparison is a clean
  // no-drop: this case isolates the WRITE failure (the can't-compare
  // alerts are pinned by (a)/(k)/(l), the prune alert by (m)).
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT_1CODE);
  seed(REG_KEY, REGISTRY_TEXT);
  globalThis.__blobState.putFaults.set(DATED_KEY, new Error('snapshot put boom'));
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // The write-failure alert closes the run as a failure, exactly like
  // the drop and can't-compare entries do -- before this change the
  // run reported ok with the fault only in the summary, which is the
  // silent behavior being removed (that day simply has no backup).
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.equal(rawBody(DATED_KEY), null, 'the failed write stored nothing');
  assert.equal(res.body.sweep.registrySnapshot.status, 'write-failed');
  assert.match(res.body.sweep.registrySnapshot.error, /snapshot put boom/);
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'no-drop', priorDate: daysAgoYmd(1), priorCodes: 1, codes: 2,
  }, 'the comparison ran clean before the write failed');
  // The fault ALSO posts to the failures array, naming itself...
  const wf = res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot');
  assert.equal(wf.length, 1, 'exactly one snapshot failures entry');
  assert.equal(wf[0].outcome, 'write-failed', 'the entry names the fault');
  assert.match(wf[0].error, /snapshot put boom/, 'the entry carries the write error');
  // ...and pruning never ran: a write failure returns before family
  // retention, so there is no pruneError and no prune entry behind
  // it (the actual control flow, pinned as-is).
  assert.equal(res.body.sweep.registrySnapshot.pruneError, undefined, 'retention is not reached after a write failure');
  assert.equal(res.body.sweep.registrySnapshot.generationsPruned, undefined, 'nothing was pruned');
  // The sweep's other work completed around the failure: retention ran
  // and the stale legacy key was healed.
  assert.equal(res.body.sweep.retentionDeleted, 1);
  assert.equal(res.body.sweep.legacy.events_intel.built, true, 'stale key still healed');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.status, 'write-failed');
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'write-failed'), 'the stored record carries the alert too');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(e) two generations on different dates coexist, each with its own day\'s content', async () => {
  reset([]);
  seedFreshWorld({});
  // Yesterday's generation, holding yesterday's smaller registry.
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT_1CODE);
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'today\'s generation holds today\'s registry');
  assert.equal(rawBody(datedKey(daysAgoYmd(1))), REGISTRY_TEXT_1CODE, 'yesterday\'s generation is untouched');
  assert.deepEqual(datedKeysPresent(), [datedKey(daysAgoYmd(1)), DATED_KEY].sort());
  assert.equal(res.body.sweep.registrySnapshot.priorCodes, 1, 'the prior generation was compared');
  assert.equal(res.body.sweep.registrySnapshot.codeDrop, undefined, 'growth is not an anomaly');
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'no-drop', priorDate: daysAgoYmd(1), priorCodes: 1, codes: 2,
  }, 'the comparison state names the prior generation and both counts');
});

test('(f) eight generations prune to the newest 7', async () => {
  reset([]);
  seedFreshWorld({});
  for (let n = 1; n <= 7; n++) seed(datedKey(daysAgoYmd(n)), '{}');
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const expected = [0, 1, 2, 3, 4, 5, 6].map((n) => datedKey(daysAgoYmd(n))).sort();
  assert.deepEqual(datedKeysPresent(), expected, 'today plus the six newest priors survive');
  assert.equal(rawBody(datedKey(daysAgoYmd(7))), null, 'the oldest generation was pruned');
  assert.ok(globalThis.__blobState.delCalls.includes('https://blob.test/' + datedKey(daysAgoYmd(7))), 'prune deleted the oldest by URL');
  assert.equal(res.body.sweep.registrySnapshot.generationsPruned, 1);
});

test('(g) the legacy undated snapshot key is removed once a dated generation exists', async () => {
  reset([]);
  seedFreshWorld({});
  seed(SNAP_KEY, 'legacy undated snapshot bytes');
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // This world is the migration moment -- legacy key present, no
  // dated prior -- so the no-prior alert fires and closes the run as
  // a failure (msg 257: it alerts every time); the legacy removal
  // below is unaffected.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.ok(res.body.sweep.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'no-prior-generation'), 'the no-prior alert fired in the migration-moment world');
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'the dated generation was written');
  assert.equal(rawBody(SNAP_KEY), null, 'the legacy key no longer lingers as a stale restore candidate');
  assert.ok(globalThis.__blobState.delCalls.includes('https://blob.test/' + SNAP_KEY), 'legacy key deleted by URL');
  assert.equal(res.body.sweep.registrySnapshot.legacySnapshotRemoved, true);
});

test('(h) a code-count DROP records the anomaly with both counts -- and the snapshot still writes', async () => {
  reset([]);
  seedFreshWorld({ oldVerdict: true });
  // Yesterday's generation knew 3 codes; today's registry has 2.
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT_3CODES);
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // Alert only: the snapshot still wrote, byte for byte...
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'the snapshot writes even when the count dropped');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  // ...both counts are in the sweep record...
  assert.equal(res.body.sweep.registrySnapshot.priorCodes, 3);
  assert.equal(res.body.sweep.registrySnapshot.codes, 2);
  assert.deepEqual(res.body.sweep.registrySnapshot.codeDrop, { priorCodes: 3, codes: 2 });
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'drop', priorDate: daysAgoYmd(1), priorCodes: 3, codes: 2,
  }, 'the comparison state names the drop with both counts');
  // ...the anomaly travels the watchdog channel (the failures list,
  // exactly like MISSING/UNREADABLE)...
  assert.ok(res.body.sweep.failures.some((f) => f.key === 'registry_snapshot' && /dropped/.test(f.error || '') && /3/.test(f.error) && /2/.test(f.error)), 'failure entry names the drop with both counts');
  // The drop entry is exactly the entry it has always posted -- the
  // can't-compare alerts added nothing to it (no outcome field).
  assert.deepEqual(res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot'), [{
    key: 'registry_snapshot',
    error: 'registry code count dropped: 3 -> 2 since snapshot ' + daysAgoYmd(1) + ' (alert only; snapshot still written)',
  }], 'the drop entry is unchanged, byte for byte');
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  // ...and the rest of the sweep still completed its work.
  assert.equal(res.body.sweep.retentionDeleted, 1);
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.equal(summary.rec.registrySnapshot.priorCodes, 3);
  assert.deepEqual(summary.rec.registrySnapshot.codeDrop, { priorCodes: 3, codes: 2 });
  assert.deepEqual(summary.rec.registrySnapshot.comparison, {
    outcome: 'drop', priorDate: daysAgoYmd(1), priorCodes: 3, codes: 2,
  });
});

test('(i) equal or increased code counts record both counts and no anomaly', async () => {
  // Equal: same count, different bytes.
  reset([]);
  seedFreshWorld({});
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT);
  seed(REG_KEY, REGISTRY_TEXT_ALT2);
  let res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.sweep.registrySnapshot.priorCodes, 2);
  assert.equal(res.body.sweep.registrySnapshot.codes, 2);
  assert.equal(res.body.sweep.registrySnapshot.codeDrop, undefined);
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'no-drop', priorDate: daysAgoYmd(1), priorCodes: 2, codes: 2,
  }, 'an equal count is a compared no-drop, not an absent comparison');
  assert.deepEqual(res.body.sweep.failures, [], 'an equal count is not an anomaly');
  // Increased: the registry grew.
  reset([]);
  seedFreshWorld({});
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT_1CODE);
  seed(REG_KEY, REGISTRY_TEXT);
  res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.sweep.registrySnapshot.priorCodes, 1);
  assert.equal(res.body.sweep.registrySnapshot.codeDrop, undefined);
  assert.deepEqual(res.body.sweep.failures, [], 'growth is not an anomaly');
});

test('(j) RESTORE PROOF: sweep, lose the registry, restore from the newest dated generation, codes resolve', async () => {
  reset([]);
  seedFreshWorld({});
  // An older generation with FEWER codes: the restore must take the
  // NEWEST generation, not just any generation.
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT_1CODE);
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'today\'s generation captured the registry');
  // The registry blob is lost (the accident the guard + snapshot exist for).
  globalThis.__blobState.blobs.delete(REG_KEY);
  const lost = await readRegistryState();
  assert.equal(lost.found, false, 'the guarded read confirms the registry is gone');
  // RESTORE, by the documented operator steps: find the dated
  // generations under the salted segment, take the NEWEST by date,
  // and copy its content back to the registry key, byte for byte.
  const generations = datedKeysPresent();
  assert.ok(generations.length >= 2, 'two generations to choose from');
  const newest = generations[generations.length - 1];
  assert.equal(newest, DATED_KEY, 'the newest generation is today\'s');
  seed(REG_KEY, rawBody(newest));
  // The codes resolve again through the guarded read, with the
  // original entries intact.
  const restored = await readRegistryState();
  assert.equal(restored.found, true, 'the registry is FOUND again after the restore');
  assert.deepEqual(restored.data, JSON.parse(REGISTRY_TEXT));
  assert.equal(restored.data.SNAP01.tripId, 'snap-trip-1');
  assert.equal(restored.data['SNAP01-G'].leaderCode, 'SNAP01');
});

test('(k) an UNPARSEABLE prior generation records comparison outcome prior-unparseable -- and the snapshot still writes', async () => {
  reset([]);
  seedFreshWorld({});
  // Yesterday's generation exists but its content is not JSON: the
  // comparison has a prior, cannot count it, and must say so in its
  // own state -- never as silence, never as a drop.
  seed(datedKey(daysAgoYmd(1)), '{not json');
  seed(REG_KEY, REGISTRY_TEXT);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // The can't-compare alert closes the run as a failure, exactly like
  // the drop entry does -- the snapshot itself written fine.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'the snapshot writes despite the unparseable prior');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'prior-unparseable', priorDate: daysAgoYmd(1), priorCodes: null, codes: 2,
  });
  // The #190 summary note stays alongside the comparison object --
  // the comparison is its explicit home, not a replacement that
  // loses the underlying error.
  assert.equal(res.body.sweep.registrySnapshot.priorSnapshot, 'unparseable');
  assert.ok(res.body.sweep.registrySnapshot.priorSnapshotError, 'the parse error is still recorded');
  assert.equal(res.body.sweep.registrySnapshot.codeDrop, undefined, 'an unparseable prior is not a drop');
  // The can't-compare case also alerts in the failures array, naming
  // itself -- an unparseable prior left it empty before, the same as
  // a compared no-drop, which is the conflation this closes.
  const unp = res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot');
  assert.equal(unp.length, 1, 'exactly one snapshot failures entry');
  assert.equal(unp[0].outcome, 'prior-unparseable', 'the entry names the case');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.deepEqual(summary.rec.registrySnapshot.comparison, {
    outcome: 'prior-unparseable', priorDate: daysAgoYmd(1), priorCodes: null, codes: 2,
  });
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'prior-unparseable'), 'the stored record carries the alert too');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(l) a FAILED family listing alerts as family-list-error -- familyListError kept, no comparison object, snapshot still writes', async () => {
  reset([]);
  seedFreshWorld({});
  seed(REG_KEY, REGISTRY_TEXT);
  // The snapshot-family listing throws (armed on the stub for exactly
  // the family prefix; the guarded registry read lists the registry
  // key's own prefix and is unaffected).
  globalThis.__blobState.listFaults.set('twize/' + SALT + '/trip_registry.snapshot.', new Error('family list boom'));
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // The can't-compare alert closes the run as a failure, exactly like
  // the drop entry does -- the snapshot itself written fine.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  // The listing fault never reached the write: today's generation is
  // stored, byte for byte.
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'the snapshot writes despite the failed family listing');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  // familyListError stays in the summary as its own field...
  assert.match(res.body.sweep.registrySnapshot.familyListError, /family list boom/);
  // ...no comparison object is set when the listing throws (#193)...
  assert.equal(res.body.sweep.registrySnapshot.comparison, undefined, 'no comparison object when the listing throws');
  // ...and the failures array gains the alert naming the case,
  // alongside the summary field (before, it stayed empty here too).
  // Retention lists the family too, so the same listing fault ALSO
  // lands as pruneError in the summary -- and since the prune fault
  // now alerts as well (msg 259), this run posts BOTH entries:
  // neither fault is deduped behind the other.
  const fle = res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot');
  assert.equal(fle.length, 2, 'both snapshot faults post entries');
  assert.deepEqual(fle.map((f) => f.outcome).sort(), ['family-list-error', 'prune-failed'], 'the entries name both cases');
  assert.match(res.body.sweep.registrySnapshot.pruneError, /family list boom/);
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.match(summary.rec.registrySnapshot.familyListError, /family list boom/);
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'family-list-error'), 'the stored record carries the listing alert too');
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'prune-failed'), 'the stored record carries the prune alert too');
  assert.equal(summary.rec.outcome, 'fail');
});

test('(m) a FAILED generation prune delete alerts as prune-failed -- pruneError kept, the new generation written, other work completed', async () => {
  reset([]);
  seedFreshWorld({ oldVerdict: true });
  // Yesterday's generation holds the same 2 codes: the comparison is
  // a clean no-drop, so the prune alert is the only failures entry.
  seed(datedKey(daysAgoYmd(1)), REGISTRY_TEXT);
  // Six older generations besides: with today's write the family is
  // 8 dated generations, so retention must delete the oldest.
  for (let n = 2; n <= 7; n++) seed(datedKey(daysAgoYmd(n)), '{}');
  seed(REG_KEY, REGISTRY_TEXT);
  // The delete of the oldest generation fails.
  globalThis.__blobState.delFaults.set('https://blob.test/' + datedKey(daysAgoYmd(7)), new Error('prune del boom'));
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  // The prune alert closes the run as a failure, like every other
  // registry_snapshot entry -- before this change a failed generation
  // delete was swallowed best-effort, recorded nowhere, and the run
  // reported ok while the family grew past the retention cap.
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  // The new generation was still written, byte for byte...
  assert.equal(rawBody(DATED_KEY), REGISTRY_TEXT, 'the new generation writes despite the failed prune');
  assert.equal(res.body.sweep.registrySnapshot.status, 'written');
  assert.deepEqual(res.body.sweep.registrySnapshot.comparison, {
    outcome: 'no-drop', priorDate: daysAgoYmd(1), priorCodes: 2, codes: 2,
  }, 'the comparison ran clean');
  // ...the failed delete is recorded as pruneError in the summary...
  assert.match(res.body.sweep.registrySnapshot.pruneError, /prune del boom/);
  assert.equal(res.body.sweep.registrySnapshot.generationsPruned, undefined, 'the only excess delete failed, so nothing was pruned');
  // ...the un-deleted generation is still there (the family sits over
  // the cap until a later sweep's delete succeeds)...
  assert.notEqual(rawBody(datedKey(daysAgoYmd(7))), null, 'the oldest generation survives its failed delete');
  assert.equal(datedKeysPresent().length, 8, 'the family holds 8 generations');
  // ...and the fault ALSO posts to the failures array, naming itself.
  const pf = res.body.sweep.failures.filter((f) => f.key === 'registry_snapshot');
  assert.equal(pf.length, 1, 'exactly one snapshot failures entry');
  assert.equal(pf[0].outcome, 'prune-failed', 'the entry names the fault');
  assert.match(pf[0].error, /prune del boom/, 'the entry carries the delete error');
  // The sweep's other work completed around the failure.
  assert.equal(res.body.sweep.retentionDeleted, 1, 'verdict retention still ran');
  const summary = allRecords().find((r) => r.kind === 'sweep-summary');
  assert.ok(summary, 'sweep-summary record written');
  assert.match(summary.rec.registrySnapshot.pruneError, /prune del boom/);
  assert.ok(summary.rec.failures.some((f) => f.key === 'registry_snapshot' && f.outcome === 'prune-failed'), 'the stored record carries the alert too');
  assert.equal(summary.rec.outcome, 'fail');
});
