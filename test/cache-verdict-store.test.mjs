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
//  - forced-run allowance (Claude msg 243 ruling; Beau's pick, Dec 10,
//    2026): force=1 skips the scheduled run cap but draws from its own
//    daily allowance of 10, counted at the gate on its own per-day
//    counter; every admitted forced run records a gate-forced-allowance
//    verdict, a refused one records the exhaustion, and neither refusal
//    text advertises an override.
//  - conditional increment (Claude msg 245): the allowance counter is
//    incremented on the registry pattern -- read with the blob's ETag,
//    write back with ifMatch, re-read and re-check per attempt, bounded
//    at 3, create-only for the day's first press. A burst of
//    simultaneous presses serializes on the ETag instead of all
//    reading the same count and passing together; a press that cannot
//    be counted exactly within the bound fails closed.
//  - contention response text (Claude msg 247): a fail-closed refusal
//    keeps the allowance-exhausted verdict (the watchdog reads the
//    verdict, not the response), but its HTTP text is its own --
//    "Too many simultaneous manual rebuilds. Try again in a moment." --
//    because the allowance was not reached on that path; only genuine
//    exhaustion carries the msg 243 allowance text.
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
// The stub's precondition error class (the module the hooks redirect
// '@vercel/blob' to), for arming persistent write contention.
const { BlobPreconditionFailedError } = await import('./stubs/vercel-blob.mjs');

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
  // The forced run records its allowance use as a gate verdict between
  // the start and section records (msg 243: admitted forced runs record
  // allowance use via the gate-verdict mechanism).
  assert.deepEqual(recs.map((r) => r.kind), ['start', 'gate-forced-allowance', 'section-events_intel', 'end']);
  const pathRe = /^twize\/verdicts\/\d{4}-\d{2}-\d{2}\/events_intel\/[^/]+\/\d{3}-[a-z0-9_-]+\.json$/;
  for (const r of recs) assert.match(r.pathname, pathRe, 'layout: ' + r.pathname);
  assert.equal(new Set(recs.map((r) => r.pathname)).size, recs.length, 'record paths are unique (write-once)');
  // recs[1] is the allowance gate record; the section verdict follows it.
  assert.equal(recs[1].rec.type, 'gate');
  assert.equal(recs[1].rec.gate, 'forced-allowance');
  assert.equal(recs[1].rec.outcome, 'allowance-admitted');
  assert.equal(recs[1].rec.count, 1);
  assert.equal(recs[1].rec.allowance, 10);
  const verdict = recs[2].rec;
  assert.equal(verdict.type, 'verdict');
  assert.equal(verdict.outcome, 'ok');
  assert.equal(verdict.mode, 'primary');
  assert.equal(verdict.catchUp, false);
  assert.equal(verdict.runId, recs[0].runId);
  assert.equal(recs[3].rec.outcome, 'ok');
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

// ---- forced-run allowance (msg 243) ------------------------------------------

function gateRecords(gate) {
  return allRecords().filter((r) => r.kind === 'gate-' + gate);
}

test('forced allowance: runs 1-10 are admitted and recorded, the 11th is refused plainly and builds nothing', async () => {
  reset(Array.from({ length: 10 }, () => textResp()));
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 1; i <= 10; i++) {
    const res = mockRes();
    await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
    assert.equal(res.statusCode, 200, 'forced run ' + i + ' admitted: ' + JSON.stringify(res.body));
  }
  assert.equal(anthropicRequests.length, 10, 'each admitted forced run built once');
  // Every admitted forced run recorded its allowance use as a gate verdict.
  const admitted = gateRecords('forced-allowance').filter((r) => r.rec.outcome === 'allowance-admitted');
  assert.equal(admitted.length, 10, 'one gate record per admitted forced run');
  assert.deepEqual(admitted.map((r) => r.rec.count).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'gate records carry the running count');
  for (const r of admitted) assert.equal(r.rec.allowance, 10, 'gate records carry the allowance');
  assert.equal(stored('twize/forced_run_count_' + today + '.json').count, 10, 'allowance counter at 10');
  // The 11th press is refused at the gate, before any build work.
  const putsBefore = (globalThis.__blobState.putCalls || []).length;
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'Manual rebuild allowance reached. Max 10 forced runs per day; scheduled runs are unaffected.', 'genuine exhaustion carries the msg 243 text verbatim');
  assert.doesNotMatch(res.body.error, /force=1|override/i, 'refusal presents no override');
  assert.equal(anthropicRequests.length, 10, 'refused run made no model call');
  const newPuts = (globalThis.__blobState.putCalls || []).slice(putsBefore);
  assert.deepEqual(newPuts.filter((p) => p === 'twize/events_intel.json'), [], 'refused run wrote no build payload');
  const refused = gateRecords('forced-allowance').filter((r) => r.rec.outcome === 'allowance-exhausted');
  assert.equal(refused.length, 1, 'the refusal is recorded as a gate verdict');
  assert.equal(refused[0].rec.count, 10);
  assert.equal(refused[0].rec.allowance, 10);
  const ends = allRecords().filter((r) => r.kind === 'end');
  assert.equal(ends[ends.length - 1].rec.outcome, 'allowance-exhausted', 'the refused run closes with the exhaustion outcome');
  assert.equal(stored('twize/forced_run_count_' + today + '.json').count, 10, 'a refused press consumes nothing');
});

test('forced allowance: forced runs never touch the scheduled cap counter', async () => {
  reset(Array.from({ length: 11 }, () => textResp()));
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < 10; i++) {
    const res = mockRes();
    await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
    assert.equal(res.statusCode, 200);
  }
  assert.equal(globalThis.__blobState.blobs.has('twize/daily_run_count_' + today + '.json'), false, 'ten forced runs left the scheduled counter unwritten');
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel' } }, res);
  assert.equal(res.statusCode, 200, 'a scheduled run is still admitted under its own cap: ' + JSON.stringify(res.body));
  assert.equal(stored('twize/daily_run_count_' + today + '.json').count, 1, 'the scheduled run consumed exactly one scheduled unit');
});

test('forced allowance: scheduled runs never consume the allowance', async () => {
  reset([textResp(), textResp(), textResp()]);
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < 2; i++) {
    const res = mockRes();
    await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel' } }, res);
    assert.equal(res.statusCode, 200);
  }
  assert.equal(globalThis.__blobState.blobs.has('twize/forced_run_count_' + today + '.json'), false, 'scheduled runs left the allowance counter unwritten');
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 200);
  const admitted = gateRecords('forced-allowance').filter((r) => r.rec.outcome === 'allowance-admitted');
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].rec.count, 1, 'the first forced run of the day counts from 1');
});

test('run-cap 429 text no longer advertises force as an override (msg 243)', async () => {
  reset([]);
  const today = new Date().toISOString().slice(0, 10);
  seed('twize/daily_run_count_' + today + '.json', { count: 7, lastRun: new Date().toISOString() });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel' } }, res);
  assert.equal(res.statusCode, 429);
  assert.doesNotMatch(res.body.error, /force=1/i, 'no force instruction in the scheduled-cap refusal: ' + res.body.error);
  assert.doesNotMatch(res.body.error, /override/i, 'no override advertisement in the scheduled-cap refusal');
  assert.match(res.body.error, /Daily run cap reached\. Max 7 cron runs per day\./, 'the cap is stated plainly');
});

test('forced allowance: a new day resets the allowance', async () => {
  reset([textResp()]);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  seed('twize/forced_run_count_' + yesterday + '.json', { count: 10, lastRun: new Date(Date.now() - 3600000).toISOString() });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 200, "yesterday's exhausted allowance does not block today: " + JSON.stringify(res.body));
  assert.equal(stored('twize/forced_run_count_' + today + '.json')?.count, 1, "today's counter starts fresh");
});

// ---- forced-run allowance: conditional increment (msg 245) ------------------

test('forced allowance burst: 20 simultaneous presses admit exactly 10 and count exactly 10', async () => {
  reset(Array.from({ length: 20 }, () => textResp()));
  const today = new Date().toISOString().slice(0, 10);
  // Fire all twenty presses without awaiting between them: every one
  // is in flight before any gate decision completes, so the presses
  // contend on the counter exactly as a parallel caller would.
  const ress = [];
  const pending = [];
  for (let i = 0; i < 20; i++) {
    const res = mockRes();
    ress.push(res);
    pending.push(handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res));
  }
  await Promise.all(pending);
  const admitted = ress.filter((r) => r.statusCode === 200);
  const refused = ress.filter((r) => r.statusCode === 429);
  assert.equal(admitted.length, 10, 'exactly the allowance is admitted (got ' + admitted.length + ' admitted, ' + refused.length + ' refused)');
  assert.equal(refused.length, 10, 'the rest of the burst is refused');
  for (const r of refused) assert.equal(r.body.error, 'Manual rebuild allowance reached. Max 10 forced runs per day; scheduled runs are unaffected.', 'burst refusals are genuine exhaustion and carry the msg 243 text verbatim');
  assert.equal(anthropicRequests.length, 10, 'only the admitted presses built');
  assert.equal(stored('twize/forced_run_count_' + today + '.json').count, 10, 'the stored count is exactly the allowance -- no overshoot, no lost press');
  const gateRecs = gateRecords('forced-allowance');
  const admittedRecs = gateRecs.filter((r) => r.rec.outcome === 'allowance-admitted');
  assert.equal(admittedRecs.length, 10, 'one admission record per admitted press');
  assert.deepEqual(admittedRecs.map((r) => r.rec.count).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'admissions counted 1..10 with no duplicates or gaps');
  assert.equal(gateRecs.filter((r) => r.rec.outcome === 'allowance-exhausted').length, 10, 'one exhaustion record per refused press');
});

test('forced allowance: a press that loses the write race retries and counts exactly once', async () => {
  reset([textResp()]);
  const today = new Date().toISOString().slice(0, 10);
  const key = 'twize/forced_run_count_' + today + '.json';
  seed(key, { count: 3, lastRun: new Date().toISOString() });
  globalThis.__blobState.blobs.get(key).etag = 'etag-seed';
  // A concurrent writer lands between this press's read and its
  // conditional write: the stored version changes (new ETag, same
  // count), so the press's ifMatch is stale when its put arrives.
  // The hook is one-shot and the run's start record is put before the
  // gate, so the hook re-arms itself until the counter's put arrives.
  const interfere = async (pathname) => {
    if (pathname !== key) {
      globalThis.__blobState.putInterference = interfere;
      return;
    }
    const e = globalThis.__blobState.blobs.get(key);
    e.etag = 'etag-concurrent';
    e.uploadedAt = new Date().toISOString();
  };
  globalThis.__blobState.putInterference = interfere;
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 200, 'the press is admitted after retrying on the fresh version: ' + JSON.stringify(res.body));
  assert.equal(stored(key).count, 4, 'the press counted exactly once (3 + 1, not 3 + 2)');
  const counterPuts = (globalThis.__blobState.putCalls || []).filter((p) => p === key);
  assert.equal(counterPuts.length, 2, 'the conflicted attempt and the successful retry both reached the store');
  const admittedRecs = gateRecords('forced-allowance').filter((r) => r.rec.outcome === 'allowance-admitted');
  assert.equal(admittedRecs.length, 1);
  assert.equal(admittedRecs[0].rec.count, 4, 'the gate record carries the retried count');
});

test('forced allowance: persistent write contention fails closed -- refused, count unchanged', async () => {
  reset([]);
  const today = new Date().toISOString().slice(0, 10);
  const key = 'twize/forced_run_count_' + today + '.json';
  seed(key, { count: 3, lastRun: new Date().toISOString() });
  globalThis.__blobState.blobs.get(key).etag = 'etag-seed';
  // Every write to the counter loses the race: the press can never be
  // counted exactly, so it must not be admitted uncounted.
  globalThis.__blobState.putFaults = new Map([[key, new BlobPreconditionFailedError()]]);
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { key: 'events_intel', force: '1' } }, res);
  assert.equal(res.statusCode, 429, 'a press that cannot be counted exactly is refused, not admitted');
  assert.equal(res.body.error, 'Too many simultaneous manual rebuilds. Try again in a moment.', 'the contention refusal has its own text (msg 247) -- the allowance was not reached: ' + res.body.error);
  assert.equal(anthropicRequests.length, 0, 'the refused press built nothing');
  assert.equal(stored(key).count, 3, 'the stored count is unchanged');
  const refusedRecs = gateRecords('forced-allowance').filter((r) => r.rec.outcome === 'allowance-exhausted');
  assert.equal(refusedRecs.length, 1, 'the failure is recorded as a gate verdict');
  assert.equal(refusedRecs[0].rec.allowance, 10);
  assert.equal(refusedRecs[0].rec.count, 3, 'the verdict keeps the frozen shape with the truthful last-read count');
  const ends = allRecords().filter((r) => r.kind === 'end');
  assert.equal(ends[ends.length - 1].rec.outcome, 'allowance-exhausted', 'the refused run closes with the exhaustion outcome');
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
  for (const n of ['CURRENT_CLOSURES', 'CLOSURES', 'DINING_CLOSURES', 'SPECIAL_EVENTS', 'CURRENT_LL_PRICING', 'TRIP_CONTEXT']) {
    dSections[n] = 'x';
    // dynStaleSection: one dynamic section stale BY AGE (built 40 days
    // ago, no expires_at against the 30-day dynamic expiry), no verdict
    // history -- the pre-288 sweep behavior case.
    dMeta[n] = (o.dynStaleSection === n)
      ? { built: true, length: 10, built_at: new Date(now - 40 * 86400000).toISOString() }
      : { ...freshMeta };
  }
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
  if (o.dynSectionFail || o.dynSectionFailThenOk) {
    // A recorded verdict history for one dynamic section (msg 288): the
    // section itself stays fresh by age above; only its verdicts vary.
    // uploadedAt is pinned explicitly per record -- the verdict readers
    // order by it, and "latest" must not ride on same-millisecond seeds.
    const section = o.dynSectionFail || o.dynSectionFailThenOk;
    const today = new Date().toISOString().slice(0, 10);
    const failPath = 'twize/verdicts/' + today + '/park_intel_dl_dynamic/earlier-run/001-section-' + section + '.json';
    seed(failPath,
      { type: 'verdict', ts: new Date(now - 2 * 3600000).toISOString(), runId: 'earlier-run', leg: 'park_intel_dl_dynamic', mode: 'primary', catchUp: false, key: 'park_intel_dl_dynamic', section, via: 'fanout', outcome: 'fail', error: 'write-conflict: conditional write could not land after 3 attempts' });
    globalThis.__blobState.blobs.get(failPath).uploadedAt = new Date(now - 2 * 3600000).toISOString();
    if (o.dynSectionFailThenOk) {
      const okPath = 'twize/verdicts/' + today + '/park_intel_dl_dynamic/later-run/001-section-' + section + '.json';
      seed(okPath,
        { type: 'verdict', ts: new Date(now - 3600000).toISOString(), runId: 'later-run', leg: 'park_intel_dl_dynamic', mode: 'primary', catchUp: false, key: 'park_intel_dl_dynamic', section, via: 'fanout', outcome: 'ok', bytes: 123 });
      globalThis.__blobState.blobs.get(okPath).uploadedAt = new Date(now - 3600000).toISOString();
    }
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

// ---- sweep: fanout recorded-failure retry (Claude msg 288) ------------------
// A fanout section whose LATEST recorded verdict is a failure counts as
// stale on the sweep even when fresh by age -- the legacy loop has
// always retried whole keys this way, but buildAllSections gated
// sections on age/expires_at alone, so CLOSURES and DINING_CLOSURES
// recorded FAIL on Dec 18, 2026 and the Dec 19 sweep skipped both as
// fresh. Case (i) fails on the pre-288 code; (ii) and (iii) are the
// guards that the retry reads only the latest verdict and leaves
// stale-by-age behavior untouched.

test('sweep fanout retry (i): fresh-by-age section whose latest verdict is fail is rebuilt', async () => {
  const closuresJson = JSON.stringify([{ name: 'Rebuilt Closure', park: 'DL', land: 'Testland', status: 'closed_for_refurbishment', closeDate: null, reopenDate: null, reopenConfidence: 'unknown', note: 'rebuilt by the sweep after a recorded failure' }]);
  reset([textResp(closuresJson)]);
  seedFreshWorld({ dynSectionFail: 'CLOSURES' });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const fan = res.body.sweep.fanout.park_intel_dl_dynamic;
  assert.equal(fan.built, 1, 'exactly the recorded-failure section rebuilt: ' + JSON.stringify(fan));
  assert.equal(fan.failed, 0, JSON.stringify(fan));
  assert.equal(anthropicRequests.length, 1, 'one build, one model call');
  const dyn = stored('twize/park_intel_dl_dynamic.json');
  const data = dyn.data && dyn.data.sections ? dyn.data : dyn;
  assert.equal(data.sections.CLOSURES[0].name, 'Rebuilt Closure', 'the rebuild landed in the blob');
  // The heal is recorded as a catch-up ok, so the NEXT sweep's latest
  // verdict for the section is this ok and the retry clears itself.
  const heal = allRecords().find((r) => r.rec.type === 'verdict' && r.rec.key === 'park_intel_dl_dynamic' && r.rec.section === 'CLOSURES' && r.rec.outcome === 'ok' && r.rec.mode === 'sweep');
  assert.ok(heal, 'the sweep heal recorded an ok verdict for the section');
  assert.equal(heal.rec.catchUp, true);
});

test('sweep fanout retry (ii): a failure followed by a later ok is NOT rebuilt', async () => {
  reset([]);
  seedFreshWorld({ dynSectionFailThenOk: 'CLOSURES' });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const fan = res.body.sweep.fanout.park_intel_dl_dynamic;
  assert.equal(fan.built, 0, 'only the latest verdict counts -- the later ok cleared the failure');
  assert.equal(anthropicRequests.length, 0, 'no build, no model call');
  const dyn = stored('twize/park_intel_dl_dynamic.json');
  const data = dyn.data && dyn.data.sections ? dyn.data : dyn;
  assert.equal(data.sections.CLOSURES, 'x', 'section content untouched');
});

test('sweep fanout retry (iii): stale-by-age with no failure history behaves as before', async () => {
  reset([textResp()]);
  seedFreshWorld({ dynStaleSection: 'SPECIAL_EVENTS' });
  const res = mockRes();
  await handler({ method: 'GET', headers: AUTH, query: { sweep: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const fan = res.body.sweep.fanout.park_intel_dl_dynamic;
  assert.equal(fan.built, 1, 'the stale-by-age section rebuilt, as before: ' + JSON.stringify(fan));
  assert.equal(fan.failed, 0, JSON.stringify(fan));
  assert.equal(anthropicRequests.length, 1, 'one build, one model call');
  const dyn = stored('twize/park_intel_dl_dynamic.json');
  const data = dyn.data && dyn.data.sections ? dyn.data : dyn;
  assert.ok(String(data.sections.SPECIAL_EVENTS).includes('Stubbed build output'), 'the rebuilt content landed');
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
