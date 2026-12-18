// Tests for the force=1 fail-closed fix + stale-marker consumers
// (Claude msg 241, Part 2):
//  - FORCE SEMANTICS: force=1 skips ONLY the freshness gate. The stored
//    payload is never deleted or cleared ahead of a build, so a
//    guard-rejected forced build leaves the last good payload exactly
//    as it was. Pinned as "no write happened": the blob stub records
//    put calls, and a rejected forced build must show ZERO puts to the
//    stored key, zero dels, unchanged bytes, unchanged uploadedAt.
//    (Pre-fix, the handler deleted the stored blob before building --
//    for EVERY legacy key, not just dining -- so any rejected forced
//    rebuild destroyed the last good payload.)
//  - SAY WHAT HAPPENED: a rejected forced build's response and verdict
//    record state "rejected; kept the last good build from <date>".
//  - STALE LABELS: generation stamps the stale marker's as-of onto the
//    dining card (menuAsOf, alongside the highlight text); the client
//    renders highlights labeled under 60 days and hides them at 60+
//    behind "Check the Disneyland app for current menu." The marker
//    survives a reoptimize (restored from the input item, like the
//    anchor stamps).
//  - AGE-OUT: a carried-forward venue last confirmed 60+ days ago
//    leaves the offered set (dining + catalog), the stored-plan scan
//    names the trips still placing it in the verdict, roster-owned
//    venues never age out, and a later harvest returns the venue fresh
//    and unmarked.
//
// The @vercel/blob import is redirected to the in-memory stub via
// test/stub-hooks.mjs; Anthropic is stubbed at the fetch layer, like
// the other cron-cache suites.
//
//   node --test test/cache-force-stale.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CRON_SECRET = 'test-secret';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.BLOB_PATH_SALT = 'fixture-salt';

const handler = (await import('../api/cron-cache.js')).default;
const buildAllSections = (await import('../api/cron-cache.js')).buildAllSections;
const { parseDiningIntelDetails, diningDetailsFor, canonicalVenueKey } = await import('../api/scaffold.js');
const reoptimize = (await import('../api/reoptimize.js')).default;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'app.html'), 'utf8');
const REOPT_SRC = fs.readFileSync(path.resolve(HERE, '..', 'api', 'reoptimize.js'), 'utf8');

// ---- extraction (the suites' established pattern for client code) ----------
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, 'function signature found: ' + signature);
  let depth = 0;
  let j = src.indexOf('{', start);
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}
const fixEncoding = new Function(extractFn(APP_SRC, 'function fixEncoding(s)') + '\nreturn fixEncoding;')();
// Extracted failure-tolerantly: on a tree without the msg 241 client
// helper, the render cases below must fail on their own assertions
// (label absent / highlights still shown), not abort the whole file.
let tpcpMenuStaleState;
try {
  tpcpMenuStaleState = new Function('fixEncoding', extractFn(APP_SRC, 'function tpcpMenuStaleState(asOf)') + '\nreturn tpcpMenuStaleState;')(fixEncoding);
} catch (e) {
  tpcpMenuStaleState = () => { throw new Error('tpcpMenuStaleState is not defined in app.html'); };
}
const diningDetailsHtml = new Function('fixEncoding', 'tpcpMenuStaleState',
  extractFn(APP_SRC, 'function diningDetailsHtml(e)') + '\nreturn diningDetailsHtml;')(fixEncoding, tpcpMenuStaleState);
const normalizeEntry = new Function(extractFn(REOPT_SRC, 'function normalizeEntry(e)') + '\nreturn normalizeEntry;')();

// ---- fetch + blob harness (same idiom as the other cron-cache suites) ------
let anthropicScript = [];
globalThis.fetch = async function (url, opts) {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
    const r = anthropicScript.shift();
    if (!r) throw new Error('no scripted Anthropic response left');
    return { status: 200, ok: true, json: async () => r };
  }
  if (u.startsWith('https://blob.test/')) {
    const p = decodeURIComponent(u.slice('https://blob.test/'.length).split('?')[0]).split('?')[0];
    const entry = globalThis.__blobState && globalThis.__blobState.blobs.get(p);
    const body = entry && entry.body != null ? entry.body : (entry && entry.json != null ? JSON.stringify(entry.json) : '{}');
    return { status: 200, ok: !!entry, json: async () => JSON.parse(body), text: async () => body };
  }
  throw new Error('unexpected fetch: ' + u);
};

function reset(script) {
  globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [] };
  anthropicScript = (script || []).slice();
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
function rawEntry(pathname) {
  return globalThis.__blobState.blobs.get(pathname) || null;
}
function putCallsTo(pathname) {
  return (globalThis.__blobState.putCalls || []).filter(p => p === pathname);
}
function resp(text, stopReason) {
  return { content: [{ type: 'text', text }], stop_reason: stopReason || 'end_turn', usage: { input_tokens: 500, output_tokens: 700, server_tool_use: { web_search_requests: 2 } } };
}
function verdictsFor(key) {
  const out = [];
  for (const [pathname, e] of globalThis.__blobState.blobs) {
    if (!pathname.startsWith('twize/verdicts/')) continue;
    const rec = JSON.parse(e.body);
    if (rec.type === 'verdict' && rec.key === key) out.push(rec);
  }
  return out;
}
const AUTH = { authorization: 'Bearer test-secret' };
function venueObj(name, extra) {
  return Object.assign({ name, park: 'DL', land: 'Some Land', resv: 'walkup', topPick: 'Signature item', kids: 'Kid option', veg: null, vegan: null, gf: null }, extra || {});
}
function harvestPayload(names) {
  return '```json\n' + JSON.stringify({ venues: names.map(n => venueObj(n)) }) + '\n```';
}
function ymdDaysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }
function isoDaysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString(); }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monD(ymd) { const d = new Date(ymd + 'T00:00:00Z'); return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate(); }

// ---- A/C/D: forced builds are fail-closed -----------------------------------

const KEPT30 = Array.from({ length: 30 }, (_, i) => 'Kept Venue ' + String(i + 1).padStart(2, '0'));

function seedLastGoodDining(builtAtIso, tsMs) {
  const venues = KEPT30.map(n => venueObj(n));
  seed('twize/dining_intel_dl.json', {
    data: venues.map(v => v.name + ' [' + v.park + ', ' + v.land + '] RESV=' + v.resv + ' | top:' + v.topPick + ' | kids:' + v.kids).join('\n'),
    venues,
    _retired: [],
    _meta: { rules: [], park_scope: 'DL', built_at: builtAtIso, count: venues.length },
    ts: tsMs,
  });
}

test('force: a guard-rejected forced dining build writes NOTHING to the stored key and says what happened (msg 241)', async () => {
  // 20 venues < the fixed floor of 25: the dining guard rejects.
  reset([resp(harvestPayload(KEPT30.slice(0, 20)))]);
  seedLastGoodDining('2026-11-15T04:00:00.000Z', Date.parse('2026-11-15T04:00:00.000Z'));
  const before = rawEntry('twize/dining_intel_dl.json');
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl', force: '1' } }, res);
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  // No write happened: zero puts to the stored key, zero dels at all,
  // and the stored entry is byte- and timestamp-identical.
  assert.deepEqual(putCallsTo('twize/dining_intel_dl.json'), [], 'a rejected forced build must not put to the stored key');
  assert.deepEqual(globalThis.__blobState.delCalls, [], 'a forced build must not delete the stored payload');
  const after = rawEntry('twize/dining_intel_dl.json');
  assert.ok(after, 'the last good payload must still be stored');
  assert.equal(after.body, before.body, 'stored content unchanged');
  assert.equal(after.uploadedAt, before.uploadedAt, 'stored uploadedAt unchanged');
  // Say what happened -- in the response and in the verdict store.
  const err = (res.body.errors || []).find(e => e.key === 'dining_intel_dl');
  assert.ok(err, 'the response carries the failure');
  assert.equal(err.keptLastGoodFrom, '2026-11-15');
  assert.equal(err.message, 'rejected; kept the last good build from 2026-11-15');
  const fails = verdictsFor('dining_intel_dl').filter(v => v.outcome === 'fail');
  assert.equal(fails.length, 1);
  assert.equal(fails[0].keptLastGoodFrom, '2026-11-15', 'the verdict record carries the kept build date');
  assert.equal(fails[0].note, 'rejected; kept the last good build from 2026-11-15');
});

test('force: the delete-before-build defect was class-wide -- a rejected forced park-hours build also keeps its last good payload', async () => {
  const map = {};
  for (let i = 0; i < 14; i++) map[ymdDaysAgo(-i)] = { dl: { open: '08:00', close: '23:00' }, dca: { open: '08:00', close: '22:00' } };
  // The model returns the Oct 22, 2026 poison shape: one flat {dl, dca}
  // object instead of a per-date map. The shape guard rejects it.
  reset([resp(JSON.stringify({ dl: { open: '08:00', close: '23:00' }, dca: { open: '08:00', close: '22:00' } }))]);
  seed('twize/park_hours_intel.json', { data: map, ts: Date.parse('2026-11-20T03:00:00.000Z') });
  const before = rawEntry('twize/park_hours_intel.json');
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'park_hours_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.deepEqual(putCallsTo('twize/park_hours_intel.json'), [], 'no put to the stored key on a rejected forced build');
  assert.deepEqual(globalThis.__blobState.delCalls, [], 'no delete of the stored payload');
  const after = rawEntry('twize/park_hours_intel.json');
  assert.ok(after && after.body === before.body && after.uploadedAt === before.uploadedAt, 'last good hours map untouched');
  const err = (res.body.errors || []).find(e => e.key === 'park_hours_intel');
  assert.equal(err.message, 'rejected; kept the last good build from 2026-11-20');
});

test('force: skips ONLY the freshness gate -- a fresh blob skips unforced, and a passing forced build replaces the payload', async () => {
  // Unforced against a FRESH blob: skipped, no write.
  reset([resp(harvestPayload(KEPT30))]);
  seedLastGoodDining(new Date().toISOString(), Date.now());
  let res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.results, [{ key: 'dining_intel_dl', skipped: true }], 'a fresh blob is freshness-gated without force');
  assert.deepEqual(putCallsTo('twize/dining_intel_dl.json'), [], 'a skipped build writes nothing');
  // Forced against the same fresh blob: builds, and the guard-passing
  // build DOES replace the payload.
  reset([resp(harvestPayload([...KEPT30.slice(0, 29), 'Brand New Harvest Venue']))]);
  seedLastGoodDining(new Date().toISOString(), Date.now());
  res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl', force: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(putCallsTo('twize/dining_intel_dl.json').length, 1, 'a passing forced build writes the payload exactly once');
  const blob = stored('twize/dining_intel_dl.json');
  assert.ok(blob.venues.some(v => v.name === 'Brand New Harvest Venue'), 'the stored payload is the new build');
});

// ---- B: the fan-out force path was already clean (audit pin) -----------------

test('force audit: a forced fan-out whose CATALOG build fails keeps the last good CATALOG section', async () => {
  // 13 text sections get scripted replies; CATALOG is built locally
  // and fails its self-parse check because the dining source is empty.
  reset(Array.from({ length: 13 }, () => resp('Section body text with enough substance to clear the shared call path short-response floor, covering the topic in complete sentences for the fixture.')));
  const now = Date.now();
  const freshMeta = { built: true, length: 10, built_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 86400000).toISOString() };
  const sections = { CATALOG: { attractions: [], venues: [{ name: 'Sentinel Venue', park: 'DL' }] } }, meta = { CATALOG: { ...freshMeta } };
  for (const n of ['LAND_MAP', 'WAIT_PATTERNS', 'CROWD_FLOW', 'ROPE_DROP_STRATEGY', 'LIGHTNING_LANE_STRATEGY', 'WALKING_ROUTES', 'DINING_TIMING', 'SHOW_AND_ENTERTAINMENT', 'FAMILY_AND_ACCESSIBILITY', 'PHOTO_AND_EXPERIENCE', 'PARK_HOP_STRATEGY', 'WEATHER_AND_COMFORT', 'PARK_SERVICES']) { sections[n] = 'x'; meta[n] = { ...freshMeta }; }
  seed('twize/park_intel_dl_stable.json', { sections, section_meta: meta });
  seed('twize/dining_intel_dl.json', { data: '', venues: [], ts: now });
  const r = await buildAllSections('park_intel_dl_stable', 'test-key', { force: true });
  assert.equal(r.failed, 1, JSON.stringify(r.errors));
  assert.equal(r.built, 13, 'the other sections still build under force');
  const blob = stored('twize/park_intel_dl_stable.json');
  const data = blob.data && blob.data.sections ? blob.data : blob;
  assert.deepEqual(data.sections.CATALOG.venues.map(v => v.name), ['Sentinel Venue'], 'the failed section keeps its last good data -- nothing was deleted ahead of the build');
});

// ---- E: stale-highlight labels ----------------------------------------------

test('stale label: generation stamps menuAsOf onto the card alongside the highlight text', () => {
  const intel = [
    'Stale Venue [DL, Some Land] RESV=walkup | top:Signature item | kids:Kid option',
    'Fresh Venue [DL, Some Land] RESV=walkup | top:Other item | kids:Other kid',
  ].join('\n');
  const staleMap = { [canonicalVenueKey('Stale Venue')]: '2026-10-28' };
  const map = parseDiningIntelDetails(intel, staleMap);
  const stale = diningDetailsFor(map, canonicalVenueKey('Stale Venue'));
  assert.equal(stale.topPick, 'Signature item');
  assert.equal(stale.menuAsOf, '2026-10-28', 'the as-of is stored on the card at generation time');
  const fresh = diningDetailsFor(map, canonicalVenueKey('Fresh Venue'));
  assert.ok(fresh && !('menuAsOf' in fresh), 'an unstamped venue carries no as-of');
  // Without the stale map the parse contract is unchanged.
  const plain = parseDiningIntelDetails(intel);
  assert.ok(!('menuAsOf' in (plain[canonicalVenueKey('Stale Venue')] || {})), 'no map, no stamp');
});

function diningCard(asOf, extra) {
  return { type: 'dining', h: 'Some Venue', dining: Object.assign({ topPick: 'Signature item', vegOption: 'Veg item', kidsOption: 'Kid item' }, asOf ? { menuAsOf: asOf } : {}, extra || {}) };
}

test('stale label: a highlight under 60 days old renders labeled with its as-of date', () => {
  const asOf = ymdDaysAgo(30);
  const html = diningDetailsHtml(diningCard(asOf));
  assert.ok(html.includes('Top pick:') && html.includes('Signature item'), 'highlights shown');
  assert.ok(html.includes('Menu details as of ' + monD(asOf)), 'labeled with the as-of date: ' + html);
  assert.ok(!html.includes('Check the Disneyland app'), 'no hide pointer under 60 days');
});

test('stale label: a highlight 60+ days old is hidden behind the Disneyland-app pointer', () => {
  const asOf = ymdDaysAgo(61);
  const html = diningDetailsHtml(diningCard(asOf, { diningUrl: undefined }));
  assert.ok(!html.includes('Signature item'), 'highlight text hidden');
  assert.ok(!html.includes('Top pick:'), 'highlight rows hidden');
  assert.ok(html.includes('Check the Disneyland app for current menu.'), 'the venue shows the app pointer instead');
});

test('stale label: the boundary is one clock -- 59 days labeled, 60 days hidden', () => {
  const shown = diningDetailsHtml(diningCard(ymdDaysAgo(59)));
  assert.ok(shown.includes('Signature item') && shown.includes('Menu details as of ' + monD(ymdDaysAgo(59))), '59 days: shown + labeled');
  const hidden = diningDetailsHtml(diningCard(ymdDaysAgo(60)));
  assert.ok(!hidden.includes('Signature item') && hidden.includes('Check the Disneyland app for current menu.'), '60 days: hidden');
});

test('stale label: an unstamped card renders exactly as before', () => {
  const html = diningDetailsHtml(diningCard(null));
  assert.ok(html.includes('Signature item'), 'highlights shown');
  assert.ok(!html.includes('Menu details as of'), 'no label without a stamp');
  assert.ok(!html.includes('Check the Disneyland app'), 'no pointer without a stamp');
});

// ---- F: the marker survives reoptimize ---------------------------------------

test('marker survival: normalizeEntry passes the dining object (and its menuAsOf) through', () => {
  const e = { t: '6:30 PM', h: 'Blue Bayou Restaurant', type: 'dining', n: '', land: 'New Orleans Square', dining: { topPick: 'Gumbo', vegOption: '', kidsOption: 'Mac', menuAsOf: '2026-10-28' } };
  const out = normalizeEntry(JSON.parse(JSON.stringify(e)));
  assert.deepEqual(out.dining, e.dining, 'the dining object rides through normalization untouched');
});

const BB = 'Blue Bayou Restaurant';
function seedReoptWorld(dayDateStr) {
  seed('twize/fixture-salt/trip_registry.json', { FORCEF1: { tripId: 'force-f1-trip', role: 'admin', status: 'active' } });
  seed('twize/park_intel_dl_stable.json', {
    data: {
      sections: {
        LAND_MAP: 'lands', WAIT_PATTERNS: 'waits', CROWD_FLOW: 'crowds', WALKING_ROUTES: 'walks',
        CATALOG: { attractions: [{ name: 'Jungle Cruise', park: 'Disneyland', land: 'Adventureland', typicalPeakWait: 35, ropeDropValue: '', llKind: 'none' }], venues: [{ name: BB, park: 'Disneyland', land: 'New Orleans Square', service: 'table', reservationPolicy: 'required' }] },
      },
    },
  });
  seed('twize/park_intel_dl_dynamic.json', { data: { sections: { CURRENT_CLOSURES: 'All attractions operating today.' } } });
  seed('twize/fixture-salt/trip_force-f1-trip.json', {
    tripConfig: {
      location: 'Disneyland',
      days: [{ date: dayDateStr, park: 'Disneyland' }],
      reservations: [],
      dining: { reservations: [{ name: BB, time: '6:30 PM', day: 1 }] },
      heldReturns: [],
      ridePreferences: { mustDo: [], wantToDo: [], skip: [] },
    },
  });
}
async function callReoptimize(body) {
  const req = { method: 'POST', url: '/api/reoptimize', headers: { 'x-forwarded-for': '10.9.0.1' }, body };
  const res = {
    code: null, payload: null,
    setHeader() {}, status(c) { this.code = c; return this; },
    json(o) { this.payload = o; return this; }, end() {},
  };
  await reoptimize(req, res);
  return res;
}

test('marker survival: a stale-labeled dining card keeps its label through a reoptimize, even when the model drops or alters the dining object', async () => {
  const day = new Date(Date.now() + 30 * 86400000);
  const dayStr = MONTHS[day.getUTCMonth()] + ' ' + day.getUTCDate() + ', ' + day.getUTCFullYear();
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayLabel = WEEKDAYS[day.getUTCDay()] + ' ' + MONTHS[day.getUTCMonth()] + ' ' + day.getUTCDate();
  const DINING = { topPick: 'Gumbo', vegOption: '', kidsOption: 'Mac', menuAsOf: '2026-10-28' };
  const ITEMS = [
    { t: '1:00 PM', h: 'Jungle Cruise', type: 'ride', n: '' },
    { t: '6:30 PM', h: BB, type: 'dining', n: '', land: 'New Orleans Square', anchor: true, reservation: true, isConfirmed: true, dining: DINING },
  ];
  const clone = (x) => JSON.parse(JSON.stringify(x));

  // Round 1: the model returns the dining card WITHOUT its dining object.
  reset([]);
  seedReoptWorld(dayStr);
  const dropped = clone(ITEMS);
  delete dropped[1].dining;
  dropped[0].t = '12:30 PM'; // a legal move, so the proposal ships
  anthropicScript = [resp(JSON.stringify({ sections: [{ title: 'Park', entries: dropped }], explanation: 'Test proposal.' }))];
  let res = await callReoptimize({ scheduleItems: clone(ITEMS), dayLabel, tripDayDate: dayStr, isInTrip: false, currentTime: null, liveWaits: null, tripCode: 'FORCEF1', heldReturns: [] });
  assert.equal(res.code, 200, JSON.stringify(res.payload));
  let out = (res.payload.sections || []).flatMap(s => s.entries || []).find(e => e.h === BB);
  assert.ok(out, 'the dining card ships');
  assert.deepEqual(out.dining, DINING, 'the label (marker + as-of) is restored from the input item when the model drops it');

  // Round 2: the model echoes a dining object but strips the label.
  reset([]);
  seedReoptWorld(dayStr);
  const altered = clone(ITEMS);
  altered[1].dining = { topPick: 'Gumbo', vegOption: '', kidsOption: 'Mac' };
  altered[0].t = '12:30 PM';
  anthropicScript = [resp(JSON.stringify({ sections: [{ title: 'Park', entries: altered }], explanation: 'Test proposal.' }))];
  res = await callReoptimize({ scheduleItems: clone(ITEMS), dayLabel, tripDayDate: dayStr, isInTrip: false, currentTime: null, liveWaits: null, tripCode: 'FORCEF1', heldReturns: [] });
  assert.equal(res.code, 200, JSON.stringify(res.payload));
  out = (res.payload.sections || []).flatMap(s => s.entries || []).find(e => e.h === BB);
  assert.deepEqual(out.dining, DINING, 'the input item is the only source: an altered echo does not ship');
});

// ---- G: age-out ---------------------------------------------------------------

function seedScanWorld() {
  seed('twize/fixture-salt/trip_registry.json', {
    SCANCODE1: { tripId: 'scan-trip-1', role: 'admin', status: 'active' },
    SCANCODE2: { tripId: 'scan-trip-2', role: 'admin', status: 'active' },
  });
  seed('twize/fixture-salt/trip_scan-trip-1.json', {
    tripConfig: {
      schedule: {
        days: [{
          items: [
            { t: '12:00 PM', h: 'Aged Out Venue', type: 'dining', venue: 'Aged Out Venue' },
            { t: '1:00 PM', h: 'Boundary Venue', type: 'quickservice' },
            { t: '2:00 PM', h: 'Catalog Aged Venue', type: 'dining', venue: 'Catalog Aged Venue' },
          ],
        }],
      },
    },
  });
  seed('twize/fixture-salt/trip_scan-trip-2.json', {
    tripConfig: { schedule: { days: [{ items: [{ t: '12:00 PM', h: 'Recent Venue', type: 'dining', venue: 'Recent Venue' }] }] } },
  });
}

test('age-out: venues unconfirmed 60+ days leave the dining offered set; the verdict names the stored plans still placing them', async () => {
  const oldAsOf = ymdDaysAgo(75), boundaryAsOf = ymdDaysAgo(60), recentAsOf = ymdDaysAgo(59);
  reset([resp(harvestPayload([...KEPT30.slice(0, 25), 'New Venue A', 'New Venue B', 'New Venue C', 'New Venue D', 'New Venue E']))]);
  const oldVenues = [
    ...KEPT30.slice(0, 25).map(n => venueObj(n)),
    venueObj('Aged Out Venue', { topPick: 'Last known pick' }),
    venueObj('Boundary Venue', { stale: { asOf: boundaryAsOf, reason: 'carry-forward' } }),
    venueObj('Recent Venue', { stale: { asOf: recentAsOf, reason: 'carry-forward' } }),
    venueObj('Stage Door Cafe', { land: 'Frontierland', resv: 'never_meal' }),
  ];
  seed('twize/dining_intel_dl.json', {
    data: oldVenues.map(v => v.name + ' [' + v.park + ', ' + v.land + '] RESV=' + v.resv + ' | top:' + v.topPick + ' | kids:' + v.kids).join('\n'),
    venues: oldVenues,
    _retired: [],
    _meta: { rules: [], park_scope: 'DL', built_at: isoDaysAgo(75), count: oldVenues.length },
    ts: Date.now() - 75 * 86400000,
  });
  seedScanWorld();
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/dining_intel_dl.json');
  const byName = new Map(blob.venues.map(v => [v.name, v]));
  assert.ok(!byName.has('Aged Out Venue'), 'a venue unconfirmed for 75 days is no longer offered');
  assert.ok(!byName.has('Boundary Venue'), 'exactly 60 days is past the one clock -- aged out');
  assert.ok(!blob.data.includes('Aged Out Venue') && !blob.data.includes('Boundary Venue'), 'aged-out venues leave the text channel too');
  const recent = byName.get('Recent Venue');
  assert.ok(recent, 'a venue at 59 days still carries');
  assert.deepEqual(recent.stale, { asOf: recentAsOf, reason: 'carry-forward' }, 'its original as-of is preserved');
  const sdc = byName.get('Stage Door Cafe');
  assert.ok(sdc, 'a roster-owned venue never ages out -- the roster restores it regardless of age');
  const oks = verdictsFor('dining_intel_dl').filter(v => v.outcome === 'ok');
  assert.equal(oks.length, 1);
  const aged = Object.fromEntries((oks[0].agedOut || []).map(a => [a.name, a]));
  assert.deepEqual(Object.keys(aged).sort(), ['Aged Out Venue', 'Boundary Venue'], 'the verdict names exactly the aged-out venues');
  assert.equal(aged['Aged Out Venue'].asOf, oldAsOf, 'an unmarked venue ages from the last good build date');
  assert.deepEqual(aged['Aged Out Venue'].trips, ['SCANCODE1'], 'the stored-plan scan names the trip still placing it');
  assert.equal(aged['Boundary Venue'].asOf, boundaryAsOf, 'a marked venue ages from its own marker date');
  assert.deepEqual(aged['Boundary Venue'].trips, ['SCANCODE1']);
  assert.ok((oks[0].carriedForward || []).includes('Recent Venue'), 'the 59-day venue is named as carried, not aged out');
  assert.ok(!(oks[0].carriedForward || []).includes('Aged Out Venue'), 'an aged-out venue is not also carried');
});

test('age-out: a later harvest returns the venue fresh and unmarked', async () => {
  const oldAsOf = ymdDaysAgo(75);
  reset([resp(harvestPayload([...KEPT30.slice(0, 29), 'Returning Venue']))]);
  const oldVenues = [
    ...KEPT30.slice(0, 25).map(n => venueObj(n)),
    venueObj('Returning Venue', { topPick: 'Last known pick', stale: { asOf: oldAsOf, reason: 'carry-forward' } }),
  ];
  seed('twize/dining_intel_dl.json', {
    data: oldVenues.map(v => v.name + ' [' + v.park + ', ' + v.land + '] RESV=' + v.resv + ' | top:' + v.topPick + ' | kids:' + v.kids).join('\n'),
    venues: oldVenues,
    _retired: [],
    _meta: { rules: [], park_scope: 'DL', built_at: isoDaysAgo(75), count: oldVenues.length },
    ts: Date.now() - 75 * 86400000,
  });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/dining_intel_dl.json');
  const v = blob.venues.find(x => x.name === 'Returning Venue');
  assert.ok(v, 'the re-harvested venue is offered again');
  assert.equal(v.topPick, 'Signature item', 'it carries the harvest data, not the last-known data');
  assert.ok(!('stale' in v), 'it loses the stale marker');
  const oks = verdictsFor('dining_intel_dl').filter(x => x.outcome === 'ok');
  assert.deepEqual(oks[0].agedOut, [], 'nothing ages out when the harvest lists the venue');
});

test('age-out: the catalog carry-forward applies the same clock and reports the same scan', async () => {
  const oldAsOf = ymdDaysAgo(75), recentAsOf = ymdDaysAgo(59);
  reset([]);
  const now = Date.now();
  const freshMeta = { built: true, length: 10, built_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 86400000).toISOString() };
  const catVenue = (name, extra) => Object.assign({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name, park: 'DL', land: 'Some Land', service: 'quickservice', reservationPolicy: 'walkup', walkupEase: 'easy' }, extra || {});
  const CAT_KEPT = ['Catalog Kept 1', 'Catalog Kept 2', 'Catalog Kept 3', 'Catalog Kept 4', 'Catalog Kept 5'];
  const CAT_NEW = ['Catalog New 1', 'Catalog New 2', 'Catalog New 3', 'Catalog New 4', 'Catalog New 5'];
  const oldCatalog = {
    attractions: [],
    venues: [
      ...CAT_KEPT.map(n => catVenue(n)),
      catVenue('Catalog Aged Venue', { stale: { asOf: oldAsOf, reason: 'carry-forward' } }),
      catVenue('Catalog Recent Venue', { stale: { asOf: recentAsOf, reason: 'carry-forward' } }),
    ],
  };
  const sections = { CATALOG: oldCatalog }, meta = { CATALOG: { built: true, length: 10, built_at: isoDaysAgo(75) } };
  for (const n of ['LAND_MAP', 'WAIT_PATTERNS', 'CROWD_FLOW', 'ROPE_DROP_STRATEGY', 'LIGHTNING_LANE_STRATEGY', 'WALKING_ROUTES', 'DINING_TIMING', 'SHOW_AND_ENTERTAINMENT', 'FAMILY_AND_ACCESSIBILITY', 'PHOTO_AND_EXPERIENCE', 'PARK_HOP_STRATEGY', 'WEATHER_AND_COMFORT', 'PARK_SERVICES']) { sections[n] = 'x'; meta[n] = { ...freshMeta }; }
  seed('twize/park_intel_dl_stable.json', { sections, section_meta: meta });
  const lines = [...CAT_KEPT, ...CAT_NEW].map(n => n + ' [DL, Some Land] RESV=walkup | top:Signature item | kids:Kid option').join('\n');
  seed('twize/dining_intel_dl.json', { data: lines, venues: [...CAT_KEPT, ...CAT_NEW].map(n => venueObj(n)), ts: now });
  seedScanWorld();
  const r = await buildAllSections('park_intel_dl_stable', 'test-key', {});
  assert.equal(r.failed, 0, JSON.stringify(r.errors));
  const blob = stored('twize/park_intel_dl_stable.json');
  const data = blob.data && blob.data.sections ? blob.data : blob;
  const byName = new Map(data.sections.CATALOG.venues.map(v => [v.name, v]));
  assert.ok(!byName.has('Catalog Aged Venue'), 'a catalog venue unconfirmed for 75 days is no longer offered');
  const recent = byName.get('Catalog Recent Venue');
  assert.ok(recent && recent.stale && recent.stale.asOf === recentAsOf, 'a 59-day catalog venue still carries with its marker');
  const catVerdicts = verdictsFor('park_intel_dl_stable').filter(v => v.section === 'CATALOG' && v.outcome === 'ok');
  assert.equal(catVerdicts.length, 1);
  assert.deepEqual(catVerdicts[0].agedOut, [{ name: 'Catalog Aged Venue', asOf: oldAsOf, trips: ['SCANCODE1'] }], 'the CATALOG verdict carries the age-out + stored-plan scan');
  assert.ok((catVerdicts[0].carriedForward || []).includes('Catalog Recent Venue'));
});
