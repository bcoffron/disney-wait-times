// Tests for the Dec 2026 completeness pass (Claude msg 232, plus the two
// msg-234 cron-cache items):
//  - FIXED FLOOR: the dining shrink floor is a fixed 25, applied to the
//    harvest's own count BEFORE the roster merge (the roster+18 derivation
//    is gone; the floor is decoupled from the roster).
//  - SET-BASED CARRY-FORWARD: a venue in the last good dining list /
//    catalog that is missing from the new harvest and is NOT roster-owned
//    is carried forward with its last-known data, marked stale with an
//    as-of date, and named in the build's verdict record for the monthly
//    location watch. Retired/renamed venues (human decisions) are never
//    resurrected.
//  - THE RESTORED NINE: roster-restored venues carry October 2026 data;
//    when a roster merge has to supply one (the harvest did not), it is
//    stamped stale as of 2026-10-28. When the harvest lists it, the data
//    is refreshed and no stamp is applied.
//
// The @vercel/blob import is redirected to the in-memory stub via
// test/stub-hooks.mjs; Anthropic is stubbed at the fetch layer, like the
// other cron-cache suites.
//
//   node --test test/cache-carry-forward.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as roster from '../api/lib/roster.js';
import {
  ROSTER_VENUES, rosterNameKey, rosterParkVenues,
  mergeRosterIntoDiningVenues, mergeRosterIntoCatalogVenues,
} from '../api/lib/roster.js';

process.env.CRON_SECRET = 'test-secret';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';

const handler = (await import('../api/cron-cache.js')).default;
const buildAllSections = (await import('../api/cron-cache.js')).buildAllSections;
const CRON_SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'api', 'cron-cache.js'), 'utf8');
const ROSTER_SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'api', 'lib', 'roster.js'), 'utf8');

// ---- fetch + blob harness (same idiom as the other cron-cache suites) ------
let anthropicScript = [];
globalThis.fetch = async function (url, opts) {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
    const r = anthropicScript.shift();
    if (!r) throw new Error('no scripted Anthropic response left');
    return { status: 200, json: async () => r };
  }
  if (u.startsWith('https://blob.test/')) {
    const p = u.slice('https://blob.test/'.length).split('?')[0];
    const entry = globalThis.__blobState && globalThis.__blobState.blobs.get(p);
    const body = entry && entry.body != null ? entry.body : (entry && entry.json != null ? JSON.stringify(entry.json) : '{}');
    return { status: 200, json: async () => JSON.parse(body), text: async () => body };
  }
  throw new Error('unexpected fetch: ' + u);
};

function reset(script) {
  globalThis.__blobState = { blobs: new Map(), delCalls: [] };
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
// Last-good build dates are NOW-RELATIVE on purpose: the production
// age-out (msg 241) drops a carried venue unconfirmed for 60+ days, so a
// fixed calendar fixture date is a time bomb -- the original fixed dates
// (catalog 2026-10-24, dining 2026-11-15) crossed the 60-day line on
// 2026-12-23 / 2027-01-14 and turned this suite red with no code change.
// The offsets sit inside their windows at any run date:
//  - dining, 10 days: the handler rebuild is driven by the blob ts (also
//    now-relative below), so this date only has to stay under the
//    60-day age-out line while remaining clearly "last good".
//  - catalog, 40 days: the fanout only rebuilds a section older than
//    the stable key's 30-day EXPIRY_DAYS, so the last good catalog must
//    be OLDER than 30 days to be rebuilt at all -- and younger than the
//    60-day age-out, or its dropped venues age out instead of carrying.
// The deliberate age-out coverage lives in cache-force-stale.test.mjs
// (75/60/59-day fixtures) and is untouched. (Same ymdDaysAgo idiom as
// that suite.)
function ymdDaysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }
const DINING_LAST_GOOD_ASOF = ymdDaysAgo(10);
const CATALOG_LAST_GOOD_ASOF = ymdDaysAgo(40);

const AUTH = { authorization: 'Bearer test-secret' };
function venueObj(name, extra) {
  return Object.assign({ name, park: 'DL', land: 'Some Land', resv: 'walkup', topPick: 'Signature item', kids: 'Kid option', veg: null, vegan: null, gf: null }, extra || {});
}

// ---- fixed floor ------------------------------------------------------------

test('floor: fixed 25 in the builder, decoupled from the roster (msg 232)', () => {
  assert.match(CRON_SRC, /const DINING_MIN_VENUES = 25;/);
  assert.doesNotMatch(CRON_SRC, /rosterDiningFloor/, 'the roster-derived floor must be gone from the builder');
  assert.doesNotMatch(ROSTER_SRC, /rosterDiningFloor|ROSTER_HARVEST_BASELINE/, 'the roster module no longer derives a floor');
  assert.equal('rosterDiningFloor' in roster, false);
  assert.equal('ROSTER_HARVEST_BASELINE' in roster, false);
});

test('dead code: the never-called rate-limit marker is deleted (msg 234)', () => {
  assert.doesNotMatch(CRON_SRC, /isRateLimited|setRateLimit|RATE_LIMIT_KEY|twize\/rate_limit/, 'defined-but-uncalled limiter must not survive as a trap');
});

// ---- the restored nine: stale stamping in the roster merges -----------------

const NINE = ['Golden Horseshoe', 'Stage Door Cafe', 'Tropical Hideaway', 'Mint Julep Bar',
  'Fiddler, Fifer and Practical Cafe', 'Shawarma Palace', 'Ghirardelli Soda Fountain and Chocolate Shop',
  'Paradise Garden Grill', 'Studio Catering Co.'];

test('nine: roster entries carry the October 2026 as-of date', () => {
  for (const n of NINE) {
    const r = ROSTER_VENUES.find(v => v.name === n);
    assert.ok(r, n + ' missing from the roster');
    assert.equal(r.dataAsOf, '2026-10-28', n + ' must carry its October data as-of date');
  }
});

test('nine: a dining merge that must supply a restored venue stamps it stale (October as-of)', () => {
  const out = mergeRosterIntoDiningVenues([]);
  assert.equal(out.length, rosterParkVenues().length);
  for (const n of NINE) {
    const v = out.find(x => x.name === n);
    assert.ok(v, n + ' not appended');
    assert.deepEqual(v.stale, { asOf: '2026-10-28', reason: 'roster-restore' }, n + ' must be marked stale with the October as-of');
  }
  // Roster venues whose data is NOT an October snapshot carry no stamp.
  for (const n of ['Bountiful Valley Brews', 'Carthay Circle Lounge', 'Magic Key Terrace']) {
    const v = out.find(x => x.name === n);
    assert.ok(v && !('stale' in v), n + ' must not be stamped stale');
  }
});

test('nine: a harvest that lists a restored venue refreshes it -- no stale stamp', () => {
  const out = mergeRosterIntoDiningVenues([venueObj('Golden Horseshoe', { topPick: 'Fresh model pick' })]);
  const gh = out.find(x => x.name === 'Golden Horseshoe');
  assert.equal(gh.topPick, 'Fresh model pick');
  assert.ok(!('stale' in gh), 'a harvested venue is refreshed data, not stale');
});

test('nine: a catalog merge that must inject a restored venue stamps it stale (October as-of)', () => {
  const { venues } = mergeRosterIntoCatalogVenues([], () => ({ service: 'quickservice', walkupEase: 'easy' }));
  for (const n of NINE) {
    const v = venues.find(x => x.name === n);
    assert.ok(v, n + ' not injected');
    assert.deepEqual(v.stale, { asOf: '2026-10-28', reason: 'roster-restore' });
  }
  const bvb = venues.find(x => x.name === 'Bountiful Valley Brews');
  assert.ok(bvb && !('stale' in bvb));
});

// ---- dining carry-forward (handler level) -----------------------------------
// Last good list: 25 kept + 5 dropped + Stage Door Cafe (roster) +
// Pacific Wharf Cafe (retired/renamed -- a human decision). New harvest:
// the 25 kept + 5 brand-new = 30 venues (passes the fixed floor of 25).

const KEPT = Array.from({ length: 25 }, (_, i) => 'Kept Venue ' + String(i + 1).padStart(2, '0'));
const DROPPED = ['Dropped Venue A', 'Dropped Venue B', 'Dropped Venue C', 'Dropped Venue D', 'Dropped Venue E'];
const NEW = ['New Venue A', 'New Venue B', 'New Venue C', 'New Venue D', 'New Venue E'];

function seedLastGoodDining() {
  const oldVenues = [
    ...KEPT.map(n => venueObj(n)),
    ...DROPPED.map(n => venueObj(n, { topPick: 'Last known pick' })),
    venueObj('Stage Door Cafe', { land: 'Frontierland', resv: 'never_meal' }),
    venueObj('Pacific Wharf Cafe', { park: 'DCA' }),
  ];
  seed('twize/dining_intel_dl.json', {
    data: oldVenues.map(v => v.name + ' [' + v.park + ', ' + v.land + '] RESV=' + v.resv + ' | top:' + v.topPick + ' | kids:' + v.kids).join('\n'),
    venues: oldVenues,
    _retired: [],
    _meta: { rules: [], park_scope: 'DL', built_at: DINING_LAST_GOOD_ASOF + 'T04:00:00.000Z', count: oldVenues.length },
    ts: Date.now() - 40 * 86400000, // stale: a plain (non-force) run rebuilds
  });
}
function harvestPayload(names) {
  return '```json\n' + JSON.stringify({ venues: names.map(n => venueObj(n)) }) + '\n```';
}

test('dining carry-forward: a harvest that drops 5 and adds 5 carries the 5 forward, stale, and names them in the verdict', async () => {
  reset([resp(harvestPayload([...KEPT, ...NEW]))]);
  seedLastGoodDining();
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/dining_intel_dl.json');
  assert.ok(blob && Array.isArray(blob.venues));
  const byName = new Map(blob.venues.map(v => [v.name, v]));
  // The 5 dropped venues are carried with last-known data + stale marker.
  for (const n of DROPPED) {
    const v = byName.get(n);
    assert.ok(v, n + ' must be carried forward');
    assert.equal(v.topPick, 'Last known pick', n + ' keeps its last-known data');
    assert.deepEqual(v.stale, { asOf: DINING_LAST_GOOD_ASOF, reason: 'carry-forward' }, n + ' stale as of the last good build');
  }
  // The 5 new venues are stored fresh (no marker).
  for (const n of NEW) {
    const v = byName.get(n);
    assert.ok(v && !('stale' in v), n + ' must be stored unmarked');
  }
  // A human-decision removal is never resurrected.
  assert.ok(!byName.has('Pacific Wharf Cafe'), 'retired venue must not be carried forward');
  assert.ok(!blob.data.includes('Pacific Wharf Cafe'));
  // The roster venue is restored by the roster (October stamp), NOT by
  // carry-forward, and is not named as carried.
  const sdc = byName.get('Stage Door Cafe');
  assert.ok(sdc, 'Stage Door Cafe must be in the stored list');
  assert.deepEqual(sdc.stale, { asOf: '2026-10-28', reason: 'roster-restore' });
  // The verdict record names exactly the carried-forward venues.
  const oks = verdictsFor('dining_intel_dl').filter(v => v.outcome === 'ok');
  assert.equal(oks.length, 1);
  assert.deepEqual(new Set(oks[0].carriedForward), new Set(DROPPED), 'verdict must list the carried-forward venues by name');
});

test('dining carry-forward: with no last good blob, a build stores the harvest + roster and carries nothing', async () => {
  reset([resp(harvestPayload([...KEPT, ...NEW]))]);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'dining_intel_dl', force: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/dining_intel_dl.json');
  assert.ok(blob && Array.isArray(blob.venues));
  assert.ok(!blob.venues.some(v => v.stale && v.stale.reason === 'carry-forward'), 'nothing may be carried without a last good list');
  const oks = verdictsFor('dining_intel_dl').filter(v => v.outcome === 'ok');
  assert.equal(oks.length, 1);
  assert.deepEqual(oks[0].carriedForward, []);
});

// ---- catalog carry-forward (fanout level) -----------------------------------
// Last good CATALOG: 5 kept + 5 dropped + Pacific Wharf Cafe (retired) +
// Golden Horseshoe (roster). New dining source: the 5 kept + 5 new lines.

const CAT_KEPT = ['Catalog Kept 1', 'Catalog Kept 2', 'Catalog Kept 3', 'Catalog Kept 4', 'Catalog Kept 5'];
const CAT_DROPPED = ['Catalog Dropped 1', 'Catalog Dropped 2', 'Catalog Dropped 3', 'Catalog Dropped 4', 'Catalog Dropped 5'];
const CAT_NEW = ['Catalog New 1', 'Catalog New 2', 'Catalog New 3', 'Catalog New 4', 'Catalog New 5'];

function catVenue(name, extra) {
  return Object.assign({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name, park: 'DL', land: 'Some Land', service: 'quickservice', reservationPolicy: 'walkup', walkupEase: 'easy' }, extra || {});
}

test('catalog carry-forward: venues missing from the new dining source are carried from the last good catalog, stale, and named in the verdict', async () => {
  reset([]);
  const now = Date.now();
  const freshMeta = { built: true, length: 10, built_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 86400000).toISOString() };
  const oldCatalog = {
    attractions: [],
    venues: [
      ...CAT_KEPT.map(n => catVenue(n)),
      ...CAT_DROPPED.map(n => catVenue(n, { topPickNote: 'last-known' })),
      catVenue('Pacific Wharf Cafe', { park: 'DCA' }),
      catVenue('Golden Horseshoe', { land: 'Frontierland' }),
    ],
  };
  const sections = { CATALOG: oldCatalog }, meta = { CATALOG: { built: true, length: 10, built_at: CATALOG_LAST_GOOD_ASOF + 'T03:00:00.000Z' } };
  for (const n of ['LAND_MAP', 'WAIT_PATTERNS', 'CROWD_FLOW', 'ROPE_DROP_STRATEGY', 'LIGHTNING_LANE_STRATEGY', 'WALKING_ROUTES', 'DINING_TIMING', 'SHOW_AND_ENTERTAINMENT', 'FAMILY_AND_ACCESSIBILITY', 'PHOTO_AND_EXPERIENCE', 'PARK_HOP_STRATEGY', 'WEATHER_AND_COMFORT', 'PARK_SERVICES']) { sections[n] = 'x'; meta[n] = { ...freshMeta }; }
  seed('twize/park_intel_dl_stable.json', { sections, section_meta: meta });
  const lines = [...CAT_KEPT, ...CAT_NEW].map(n => n + ' [DL, Some Land] RESV=walkup | top:Signature item | kids:Kid option').join('\n');
  seed('twize/dining_intel_dl.json', { data: lines, venues: [...CAT_KEPT, ...CAT_NEW].map(n => venueObj(n)), ts: now });

  const r = await buildAllSections('park_intel_dl_stable', 'test-key', {});
  assert.equal(r.failed, 0, JSON.stringify(r.errors));
  const blob = stored('twize/park_intel_dl_stable.json');
  const data = blob.data && blob.data.sections ? blob.data : blob;
  const venues = data.sections.CATALOG.venues;
  const byName = new Map(venues.map(v => [v.name, v]));
  for (const n of CAT_DROPPED) {
    const v = byName.get(n);
    assert.ok(v, n + ' must be carried forward into the catalog');
    assert.deepEqual(v.stale, { asOf: CATALOG_LAST_GOOD_ASOF, reason: 'carry-forward' }, n + ' stale as of the last good catalog build');
  }
  for (const n of CAT_NEW) assert.ok(byName.has(n) && !('stale' in byName.get(n)), n + ' stored fresh');
  assert.ok(!byName.has('Pacific Wharf Cafe'), 'retired venue must not be resurrected into the catalog');
  // Golden Horseshoe returns via the roster (October stamp), not carry-forward.
  const gh = byName.get('Golden Horseshoe');
  assert.ok(gh, 'Golden Horseshoe must be in the catalog');
  assert.deepEqual(gh.stale, { asOf: '2026-10-28', reason: 'roster-restore' });
  // The CATALOG verdict names exactly the carried-forward venues.
  const catVerdicts = verdictsFor('park_intel_dl_stable').filter(v => v.section === 'CATALOG' && v.outcome === 'ok');
  assert.equal(catVerdicts.length, 1);
  assert.deepEqual(new Set(catVerdicts[0].carriedForward), new Set(CAT_DROPPED));
});
