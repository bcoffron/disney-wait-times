// Tests for the Dec 2026 cache-clobber fix (Claude msg 284):
// Thursday single-section builds and the daily sweep's fanout were
// silently overwriting each other -- every writer of a sectioned
// park_intel blob did read-modify-write against the CDN-cached blob
// URL, so a stale read written back dropped sections other runs had
// landed (DINING_CLOSURES lost its Dec 3/10/17 builds under ok
// verdicts). The fix: cache-busted reads, the ETag taken from the
// response that delivered the content, ifMatch-conditional writes
// with bounded re-read/re-merge retries, fail-not-ok verdicts when a
// write cannot land, and no write at all from a fanout that built
// nothing.
//
// The fetch stub below models the CDN honestly: it can be armed to
// serve a STALE snapshot (old body + old ETag) for a bounded number of
// reads, cache-bust or not. On pristine code every scenario below
// loses a landed section or writes on a no-op run; with the fix the
// conditional write refuses the stale base and the retry lands on the
// current one.
//
//   node --test test/cache-clobber.test.mjs
//
// Weak-ETag cases (Dec 2026; Claude msg 286, ruling (A)): production
// fetch responses for these blobs come back gzip-encoded, and the
// CDN weakens the ETag on encoded responses (W/"...") while the
// store's etag is the strong quoted value -- the Dec 18 forced
// restores failed loudly on exactly that mismatch. The fix strips a
// leading W/ ONLY when the read response carries a Content-Encoding
// header. Cases 1 and 2 fail on the shipped (msg 284) code and pass
// with the normalization; case 3 passes on both -- it is the guard
// that the normalization did not become an unconditional strip.
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CRON_SECRET = 'test-secret-x';
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = 'test-key';

const handler = (await import('../api/cron-cache.js')).default;
const blobStub = await import('./stubs/vercel-blob.mjs');

const DYN = 'twize/park_intel_dl_dynamic.json';
const DYNAMIC_SECTIONS = ['CURRENT_CLOSURES', 'CLOSURES', 'DINING_CLOSURES', 'SPECIAL_EVENTS', 'CURRENT_LL_PRICING', 'TRIP_CONTEXT'];

// ---- fetch stub -----------------------------------------------------------
let anthropicScript = [];
// pathname -> { body, etag, serves } : while serves > 0, reads of this
// pathname return the snapshot instead of the stored entry.
let staleArm = new Map();

globalThis.fetch = async function (url, opts) {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
    const r = anthropicScript.shift();
    if (!r) throw new Error('no scripted Anthropic response left');
    return { status: 200, ok: true, headers: { get: () => null }, json: async () => r };
  }
  if (u.startsWith('https://blob.test/')) {
    const p = u.slice('https://blob.test/'.length).split('?')[0];
    const arm = staleArm.get(p);
    if (arm && arm.serves > 0) {
      arm.serves -= 1;
      return {
        status: 200, ok: true,
        headers: { get: (h) => { const k = String(h).toLowerCase(); if (k === 'etag') return arm.etag; if (k === 'content-encoding') return arm.encoding != null ? arm.encoding : null; return null; } },
        json: async () => JSON.parse(arm.body),
        text: async () => arm.body,
      };
    }
    const entry = globalThis.__blobState && globalThis.__blobState.blobs.get(p);
    const body = entry && entry.body != null ? entry.body : '{}';
    const etag = entry ? entry.etag : null;
    // Weak-serve model (msg 286): an entry seeded with weakServe
    // delivers its CURRENT body under the weak form of its store etag,
    // with a gzip Content-Encoding when weakServe === 'gzip' and no
    // encoding header when weakServe === 'none' -- the two production
    // shapes the normalization has to tell apart.
    const servedEtag = entry && entry.weakServe ? 'W/' + entry.etag : etag;
    const servedEnc = entry && entry.weakServe === 'gzip' ? 'gzip' : null;
    return {
      status: 200, ok: true,
      headers: { get: (h) => { const k = String(h).toLowerCase(); if (k === 'etag') return servedEtag; if (k === 'content-encoding') return servedEnc; return null; } },
      json: async () => JSON.parse(body),
      text: async () => body,
    };
  }
  throw new Error('unexpected fetch: ' + u);
};

let seedSeq = 0;
function seed(pathname, obj, etag, opts) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  seedSeq += 1;
  globalThis.__blobState.blobs.set(pathname, {
    pathname, url: 'https://blob.test/' + pathname, downloadUrl: 'https://blob.test/' + pathname,
    size: body.length, body, uploadedAt: new Date().toISOString(), etag: etag || ('etag-seed-' + seedSeq),
    weakServe: opts && opts.weakServe,
  });
  return globalThis.__blobState.blobs.get(pathname);
}
function storedData(pathname) {
  const e = globalThis.__blobState.blobs.get(pathname);
  if (!e) return null;
  const raw = JSON.parse(e.body);
  return (raw && raw.data && raw.data.sections) ? raw.data : raw;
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
function jsonResp(text) {
  return {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 200, server_tool_use: { web_search_requests: 1 } },
  };
}
function closureEntry(name) {
  return [{ name, park: 'DL', land: 'Testland', status: 'closed_for_refurbishment', closeDate: null, reopenDate: null, reopenConfidence: 'unknown', note: 'test entry' }];
}
// Fixture build stamps are NOW-RELATIVE on purpose. The fanout's
// staleness test (buildAllSections -> isStale in api/cron-cache.js,
// for a section whose meta carries no expires_at) rebuilds a section
// when its age is negative (a stamp in the future) or greater than
// the key's EXPIRY_DAYS -- park_intel_dl_dynamic: 30 days. A fixed
// calendar stamp is a time bomb: the original fixed dates (base
// 2026-11-26, Thursday sections 2026-12-17) crossed the 30-day line
// on 2026-12-26 and turned this suite red with no code change -- the
// fanout suddenly tried to heal DINING_CLOSURES (from the stale
// base's stamp), CURRENT_LL_PRICING and TRIP_CONTEXT alongside
// SPECIAL_EVENTS, and the one scripted Anthropic response ran out.
// The offsets sit inside BOTH bounds of their windows at any run
// date and any time of day:
//  - base (10 days) and Thursday (4 days) stamps are FRESH: in the
//    past (> 0 days old) and younger than the 30-day expiry (< 30),
//    so the fanout leaves those sections alone and only the flush's
//    merge-onto-a-fresh-read protection is exercised. Thursday is
//    newer than the base because Thursday's builds landed on top of
//    the older snapshot.
//  - the SPECIAL_EVENTS stamp (45 days) is STALE: older than the
//    30-day expiry (> 30), making it the one section the fanout
//    heals. Section staleness has no upper age bound in the fanout
//    path (the 60-day age-out applies to catalog venues, not
//    sections); 45 keeps it the stalest stamp in the fixture
//    without inventing an ancient history.
// Do not "simplify" these back to fixed dates or a single shared
// offset -- each stamp's window is the scenario. The single-section
// cases below use the same stamps but never consult section age (an
// explicit &section= build always builds), so the offsets bind only
// the fanout cases. (Same now-relative pattern as PR #213 in
// cache-carry-forward.test.mjs.)
function isoDaysAgo(n, hhmmss) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) + 'T' + hhmmss + 'Z';
}
const BASE_STAMP = isoDaysAgo(10, '04:30:54.647');        // the pre-Thursday base snapshot
const THU_CLOSURES_STAMP = isoDaysAgo(4, '04:01:07.023'); // Thursday 04:00 build
const THU_CURRENT_STAMP = isoDaysAgo(4, '04:15:52.965');  // Thursday 04:15 build
const THU_DINING_STAMP = isoDaysAgo(4, '04:30:59.227');   // Thursday 04:30 build
const STALE_EVENTS_STAMP = isoDaysAgo(45, '04:00:00.000'); // the one stale section
function dynBlob(sections, meta) {
  return { built_at: BASE_STAMP, park: 'Disneyland', cache_type: 'dynamic', trip_code: 'BCDIS2026', sections, section_meta: meta, last_section_built: 'DINING_CLOSURES', last_updated: BASE_STAMP, sections_built: Object.keys(meta).length };
}
function oldMeta() {
  const m = {};
  for (const n of DYNAMIC_SECTIONS) m[n] = { built: true, length: 100, built_at: BASE_STAMP };
  return m;
}
function runSection(section) {
  const res = mockRes();
  return handler({ method: 'GET', headers: { authorization: 'Bearer test-secret-x' }, query: { key: 'park_intel_dl_dynamic', section } }, res).then(() => res);
}
function runFanout() {
  const res = mockRes();
  return handler({ method: 'GET', headers: { authorization: 'Bearer test-secret-x' }, query: { key: 'park_intel_dl_dynamic' } }, res).then(() => res);
}
function verdictsFor(section) {
  const out = [];
  for (const [pathname, e] of globalThis.__blobState.blobs) {
    if (!pathname.startsWith('twize/verdicts/')) continue;
    const rec = JSON.parse(e.body);
    if (rec && rec.type === 'verdict' && rec.key === 'park_intel_dl_dynamic' && rec.section === section) out.push(rec);
  }
  return out.sort((a, b) => (a.ts < b.ts ? -1 : 1));
}
function reset() {
  globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [] };
  staleArm = new Map();
  anthropicScript = [];
}

test('thursday self-clobber: a single-section build reading a stale base cannot drop the previous build', async () => {
  reset();
  const sections = { CLOSURES: closureEntry('OLD CLOSURES'), CURRENT_CLOSURES: 'OLD CURRENT TEXT: the current closures rundown as prose, the shape this section is stored in.', DINING_CLOSURES: closureEntry('OLD DINING') };
  const seeded = seed(DYN, { data: dynBlob(sections, oldMeta()), ts: Date.now() });

  // 04:00 run lands new CLOSURES.
  anthropicScript = [jsonResp(JSON.stringify(closureEntry('NEW CLOSURES')))];
  const resA = await runSection('CLOSURES');
  assert.equal(resA.statusCode, 200, JSON.stringify(resA.body));
  assert.equal(storedData(DYN).sections.CLOSURES[0].name, 'NEW CLOSURES');

  // 04:15 run's read is served the pre-04:00 snapshot (CDN lag), twice
  // over: enough for a first attempt, not for a retry.
  staleArm.set(DYN, { body: seeded.body, etag: seeded.etag, serves: 1 });
  anthropicScript = [jsonResp('NEW CURRENT TEXT: the refreshed current closures rundown as prose, with the day\'s refurbishments and returns described in full sentences for guests.')];
  const resB = await runSection('CURRENT_CLOSURES');
  assert.equal(resB.statusCode, 200, JSON.stringify(resB.body));

  const after = storedData(DYN);
  assert.ok(String(after.sections.CURRENT_CLOSURES).includes('NEW CURRENT TEXT'), 'the 04:15 build landed');
  assert.equal(after.sections.CLOSURES[0].name, 'NEW CLOSURES', 'the 04:00 build survived the 04:15 write');
  assert.equal(after.sections.DINING_CLOSURES[0].name, 'OLD DINING', 'untouched sections untouched');
  const v = verdictsFor('CURRENT_CLOSURES');
  assert.equal(v[v.length - 1].outcome, 'ok', 'landed write verdicts ok');
});

test('no-op fanout writes nothing: no put, no last_updated re-stamp (ruling (a))', async () => {
  reset();
  const sections = {};
  const meta = {};
  const future = new Date(Date.now() + 20 * 86400000).toISOString();
  for (const n of DYNAMIC_SECTIONS) {
    sections[n] = 'fresh ' + n;
    meta[n] = { built: true, length: 100, built_at: new Date().toISOString(), expires_at: future };
  }
  const seeded = seed(DYN, { data: dynBlob(sections, meta), ts: Date.now() });
  const putsBefore = globalThis.__blobState.putCalls.filter((p) => p === DYN).length;

  const res = await runFanout();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.fanout.built, 0, 'nothing was stale, nothing built');

  const putsAfter = globalThis.__blobState.putCalls.filter((p) => p === DYN).length;
  assert.equal(putsAfter, putsBefore, 'no write to the blob on a no-op run');
  const after = globalThis.__blobState.blobs.get(DYN);
  assert.equal(after.body, seeded.body, 'stored bytes identical: uploadedAt cannot move');
  assert.equal(after.etag, seeded.etag, 'stored version unchanged');
});

test('sweep-style fanout heal on a stale base cannot drop thursday sections', async () => {
  reset();
  // Store state AFTER Thursday: DINING_CLOSURES carries the new build.
  const sections = { CLOSURES: closureEntry('THU CLOSURES'), CURRENT_CLOSURES: 'THU CURRENT TEXT: prose rundown.', DINING_CLOSURES: closureEntry('THU DINING'), SPECIAL_EVENTS: 'old events', CURRENT_LL_PRICING: 'old pricing', TRIP_CONTEXT: 'old context' };
  const meta = oldMeta();
  meta.DINING_CLOSURES = { built: true, length: 100, built_at: THU_DINING_STAMP };
  meta.CLOSURES = { built: true, length: 100, built_at: THU_CLOSURES_STAMP };
  meta.CURRENT_CLOSURES = { built: true, length: 100, built_at: THU_CURRENT_STAMP };
  // SPECIAL_EVENTS is the one stale section the fanout will heal.
  meta.SPECIAL_EVENTS = { built: true, length: 100, built_at: STALE_EVENTS_STAMP };
  seed(DYN, { data: dynBlob(sections, meta), ts: Date.now() });

  // The fanout's reads are served the base from BEFORE Thursday's
  // DINING_CLOSURES write (old body, old etag), for its first two reads.
  const staleSections = { ...sections, DINING_CLOSURES: closureEntry('OLD DINING') };
  const staleMeta = { ...meta, DINING_CLOSURES: { built: true, length: 100, built_at: BASE_STAMP } };
  staleArm.set(DYN, { body: JSON.stringify({ data: dynBlob(staleSections, staleMeta), ts: Date.now() }), etag: 'etag-stale-base', serves: 2 });

  anthropicScript = [jsonResp('Fresh special events guidance for the season: ticketed evenings, seasonal overlays, and the parade schedule changes guests should plan around this month, described in full.')];
  const res = await runFanout();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.fanout.built, 1, 'only the stale section built');
  assert.equal(res.body.fanout.failed, 0, JSON.stringify(res.body.fanout.errors));

  const after = storedData(DYN);
  assert.equal(after.sections.DINING_CLOSURES[0].name, 'THU DINING', 'thursday dining build survived the fanout flush');
  assert.equal(after.sections.CLOSURES[0].name, 'THU CLOSURES', 'thursday closures build survived');
  assert.ok(String(after.sections.CURRENT_CLOSURES).includes('THU CURRENT TEXT'), 'thursday current-closures build survived');
  assert.ok(String(after.sections.SPECIAL_EVENTS).includes('Fresh special events'), 'the healed section landed');
});

test('write that cannot land after bounded retries records fail, not ok (single-section)', async () => {
  reset();
  const sections = { CLOSURES: closureEntry('OLD CLOSURES'), CURRENT_CLOSURES: closureEntry('OLD CURRENT'), DINING_CLOSURES: closureEntry('OLD DINING') };
  seed(DYN, { data: dynBlob(sections, oldMeta()), ts: Date.now() });

  // Every put to the dynamic blob is preceded by a concurrent write
  // landing first (the hook re-arms itself), so every conditional
  // write loses its race.
  const st = globalThis.__blobState;
  let inHook = false;
  const interfere = async (pathname) => {
    st.putInterference = interfere;
    if (pathname !== DYN || inHook) return;
    inHook = true;
    try {
      const cur = st.blobs.get(DYN);
      const data = JSON.parse(cur.body);
      data.data.last_updated = new Date().toISOString();
      await blobStub.put(DYN, JSON.stringify(data), { access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: true });
    } finally { inHook = false; }
  };
  st.putInterference = interfere;

  anthropicScript = [jsonResp(JSON.stringify(closureEntry('NEW CLOSURES')))];
  const res = await runSection('CLOSURES');
  st.putInterference = null;

  assert.equal(res.statusCode, 500, 'the build fails loudly: ' + JSON.stringify(res.body));
  const v = verdictsFor('CLOSURES');
  assert.ok(v.length >= 1, 'a verdict was recorded');
  assert.equal(v[v.length - 1].outcome, 'fail', 'newest verdict is fail, not ok');
  assert.equal(storedData(DYN).sections.CLOSURES[0].name, 'OLD CLOSURES', 'the unlanded build is not in the store');
});

test('weak etag + gzip encoding: a fresh read lands (msg 286 case 1)', async () => {
  reset();
  const sections = { CLOSURES: closureEntry('OLD CLOSURES'), CURRENT_CLOSURES: 'OLD CURRENT TEXT: prose rundown.', DINING_CLOSURES: closureEntry('OLD DINING') };
  // The store etag is the strong quoted value; every read of the
  // current copy delivers it weakened (W/...) under a gzip
  // Content-Encoding -- the production shape from the Dec 18 restores.
  seed(DYN, { data: dynBlob(sections, oldMeta()), ts: Date.now() }, '"store-v1"', { weakServe: 'gzip' });

  anthropicScript = [jsonResp(JSON.stringify(closureEntry('NEW CLOSURES')))];
  const res = await runSection('CLOSURES');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(storedData(DYN).sections.CLOSURES[0].name, 'NEW CLOSURES', 'the build landed through the weak-etag read');
  assert.equal(storedData(DYN).sections.DINING_CLOSURES[0].name, 'OLD DINING', 'untouched sections untouched');
  const v = verdictsFor('CLOSURES');
  assert.equal(v[v.length - 1].outcome, 'ok', 'landed write verdicts ok');
});

test('weak etag + gzip encoding: a stale read is still refused (msg 286 case 2)', async () => {
  reset();
  const sections = { CLOSURES: closureEntry('OLD CLOSURES'), CURRENT_CLOSURES: 'CURRENT TEXT: prose rundown.', DINING_CLOSURES: closureEntry('CURRENT DINING') };
  const seeded = seed(DYN, { data: dynBlob(sections, oldMeta()), ts: Date.now() }, '"store-v2"', { weakServe: 'gzip' });

  // The first read is served a stale snapshot whose etag is the weak
  // form of the OLD version's etag, also gzip-encoded. Normalization
  // strips the W/ -- and the check still refuses it, because the
  // stripped value is the old version's, not the store's current one.
  // The retry reads the current copy (weak + gzip) and lands.
  const staleSections = { ...sections, DINING_CLOSURES: closureEntry('STALE DINING') };
  staleArm.set(DYN, { body: JSON.stringify({ data: dynBlob(staleSections, oldMeta()), ts: Date.now() }), etag: 'W/"store-v1"', encoding: 'gzip', serves: 1 });

  anthropicScript = [jsonResp(JSON.stringify(closureEntry('NEW CLOSURES')))];
  const res = await runSection('CLOSURES');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const after = storedData(DYN);
  assert.equal(after.sections.CLOSURES[0].name, 'NEW CLOSURES', 'the build landed on the retry');
  assert.equal(after.sections.DINING_CLOSURES[0].name, 'CURRENT DINING', 'the stale base did not clobber the current section');
  const v = verdictsFor('CLOSURES');
  assert.equal(v[v.length - 1].outcome, 'ok', 'landed write verdicts ok');
  assert.ok(seeded.etag === '"store-v2"', 'seed sanity');
});

test('weak etag with NO encoding is refused (msg 286 case 3)', async () => {
  reset();
  const sections = { CLOSURES: closureEntry('OLD CLOSURES'), CURRENT_CLOSURES: 'OLD CURRENT TEXT: prose rundown.', DINING_CLOSURES: closureEntry('OLD DINING') };
  // Same weak form as case 1, but the response carries no
  // Content-Encoding: the W/ must NOT be stripped, so the tag counts
  // as a mismatch and the write is refused -- loudly, after the bound.
  seed(DYN, { data: dynBlob(sections, oldMeta()), ts: Date.now() }, '"store-v3"', { weakServe: 'none' });

  anthropicScript = [jsonResp(JSON.stringify(closureEntry('NEW CLOSURES')))];
  const res = await runSection('CLOSURES');
  assert.equal(res.statusCode, 500, 'the build fails loudly rather than landing on an unexplained weak tag: ' + JSON.stringify(res.body));
  const v = verdictsFor('CLOSURES');
  assert.ok(v.length >= 1, 'a verdict was recorded');
  assert.equal(v[v.length - 1].outcome, 'fail', 'newest verdict is fail, not ok');
  assert.equal(storedData(DYN).sections.CLOSURES[0].name, 'OLD CLOSURES', 'nothing landed');
});
