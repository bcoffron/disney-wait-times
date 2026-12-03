// Park-hours midnight-close suite (Claude msg 228 item 4).
//
// The defect: Disneyland closes at midnight on many nights and after
// midnight on special nights (New Year's Eve). The stored close is
// what the parks publish — "00:00", "01:00" — but read naively those
// are minutes 0 and 60, the START of the day, so consumers treated the
// park as closed before it opened: the scaffold horizon collapsed,
// the completeness rule judged days against a 1 AM "close", the
// ride-alert gate suppressed post-midnight rides all evening (the
// parked ride-alert midnight-hour bug), and the watchdog validator
// rejected the whole hours map.
//
// The fix is ONE shared parse (api/lib/park-hours.js): a close at or
// before the open is after midnight (+24h). This suite runs EVERY
// consumer against the same fixture matrix — closes "00:00" (1440),
// "01:00" (1500), and a normal "22:00" (1320) control, open "08:00" —
// through each consumer's REAL code path:
//   - the shared helper itself
//   - the cron-cache builder validator (analyzeParkHoursMap)
//   - the generateschedule PARK_HOURS line parser (extracted verbatim)
//   - the schedule engine (parseParkHoursForDate + deriveBlocks)
//   - the scaffold edges that consume the minutes (headliner final-90
//     incl. the RSR rule, the Toontown fireworks-night cutoff, and the
//     buildSkeleton run-to-close horizon)
//   - the ride-alert monitor (evaluateRideEligibility / window ends)
//   - the client mirrors that cannot import the helper: app.html's
//     _tpcpCloseMinutesForDay (completeness supplier) and
//     getParkHoursForDate (park-open window), pretrip.html's
//     _closeMinutesFor (completeness supplier) — extracted verbatim
//     and pinned to the SAME outcomes as the helper.
//
// Against pre-fix code the "01:00" case fails in every parser (and the
// "00:00" case fails in getParkHoursForDate); the controls pass both
// ways, as they should.
//
//   node --test test/park-hours-midnight.test.mjs
import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ---- stubs: @vercel/blob + web-push (same inline-hook pattern as the
// ride-alert suite) so cron-cache and cron-push-monitor import cleanly.
const blobStubSrc = [
  'function store() {',
  '  if (!globalThis.__midnightBlob) globalThis.__midnightBlob = new Map();',
  '  return globalThis.__midnightBlob;',
  '}',
  'export async function list(opts) {',
  '  const prefix = (opts && opts.prefix) || "";',
  '  const blobs = [];',
  '  for (const [pathname, body] of store()) {',
  '    if (!prefix || pathname.startsWith(prefix)) {',
  '      blobs.push({ pathname, url: "https://blob.test/" + pathname, downloadUrl: "https://blob.test/" + pathname, uploadedAt: new Date().toISOString() });',
  '    }',
  '  }',
  '  return { blobs };',
  '}',
  'export async function put(pathname, body) {',
  '  store().set(pathname, String(body));',
  '  return { url: "https://blob.test/" + pathname, pathname };',
  '}',
  'export async function del() {}',
  'export async function get() { return null; }',
].join('\n');
const webpushStubSrc = [
  'export default {',
  '  setVapidDetails() {},',
  '  async sendNotification() { return {}; },',
  '};',
].join('\n');
const hooksSrc = [
  'let blobUrl = "", wpUrl = "";',
  'export async function initialize(data) { blobUrl = data.blob; wpUrl = data.wp; }',
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier === '@vercel/blob') return { url: blobUrl, shortCircuit: true };",
  "  if (specifier === 'web-push') return { url: wpUrl, shortCircuit: true };",
  '  return nextResolve(specifier, context);',
  '}',
].join('\n');
register('data:text/javascript;base64,' + Buffer.from(hooksSrc).toString('base64'), {
  data: {
    blob: 'data:text/javascript;base64,' + Buffer.from(blobStubSrc).toString('base64'),
    wp: 'data:text/javascript;base64,' + Buffer.from(webpushStubSrc).toString('base64'),
  },
});

process.env.CRON_SECRET = 'midnight-test-secret';
process.env.ADMIN_KEY = 'midnight-test-admin';
process.env.VAPID_PUBLIC_KEY = 'midnight-pub';
process.env.VAPID_PRIVATE_KEY = 'midnight-priv';
delete process.env.APNS_KEY_ID;
delete process.env.APNS_KEY_P8;
delete process.env.BLOB_PATH_SALT;

const helper = await import('../api/lib/park-hours.js');
const { parkDayMinutes, normalizeCloseMin, dayClockMin } = helper;
const engine = await import('../api/schedule-engine.js');
const scaffold = await import('../api/scaffold.js');
const cronCache = await import('../api/cron-cache.js');
const monitor = await import('../api/cron-push-monitor.js');

const genSrc = readFileSync(new URL('../api/generateschedule.js', import.meta.url), 'utf8');
const appHtml = readFileSync(new URL('../app.html', import.meta.url), 'utf8');
const pretripHtml = readFileSync(new URL('../pretrip.html', import.meta.url), 'utf8');

// The fixture matrix: stored close -> park-day close minutes.
const FIXTURES = [
  { close: '00:00', close12: '12:00 AM', expect: 1440 },
  { close: '01:00', close12: '1:00 AM', expect: 1500 },
  { close: '22:00', close12: '10:00 PM', expect: 1320 },
];
const OPEN = '08:00';
const OPEN12 = '8:00 AM';

// ------------------------------------------------------------ helper
test('shared helper: close at or before open is after midnight', () => {
  for (const f of FIXTURES) {
    assert.deepEqual(parkDayMinutes(OPEN, f.close), { openMin: 480, closeMin: f.expect }, 'close ' + f.close);
  }
  assert.equal(normalizeCloseMin(480, 0), 1440);
  assert.equal(normalizeCloseMin(480, 60), 1500);
  assert.equal(normalizeCloseMin(480, 1320), 1320);
  assert.equal(normalizeCloseMin(480, 480), 1920, 'close equal to open is a full 24h span, not zero-length');
  assert.equal(parkDayMinutes(OPEN, 'banana'), null);
  assert.equal(parkDayMinutes('banana', '22:00'), null);
  // Day-clock reads (item starts / window ends on a park day).
  assert.equal(dayClockMin(30, 480), 1470, '12:30 AM item on an 8 AM day is after midnight');
  assert.equal(dayClockMin(0, 480), 1440);
  assert.equal(dayClockMin(480, 480), 480, 'an item at open stays at open');
  assert.equal(dayClockMin(1350, 480), 1350);
  assert.equal(dayClockMin(-1, 480), -1, 'unparseable sentinel passes through');
});

// ------------------------------------------------- builder validator
function ymd(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return d.toISOString().slice(0, 10);
}
test('builder validator: a 14-day map of midnight/past-midnight closes validates whole', () => {
  const map = {};
  for (let i = -1; i < 13; i++) {
    map[ymd(i)] = { dl: { open: '08:00', close: '00:00' }, dca: { open: '08:00', close: '22:00' } };
  }
  // Inside the next-3-days coverage window: a 1 AM close, and a 3:30 AM
  // close — past the old validator's 03:00 cap, valid under the
  // general rule (a close at or before the open is after midnight).
  map[ymd(0)].dl.close = '01:00';
  map[ymd(1)].dl.close = '03:30';
  const a = cronCache.analyzeParkHoursMap(map);
  assert.equal(a.ok, true, 'map must validate: ' + JSON.stringify(a.dropped));
  assert.equal(a.valid, 14);
  assert.equal(a.dropped.length, 0);
  // The stored values stay what the parks publish (no rewriting).
  assert.equal(a.map[ymd(0)].dl.close, '01:00');
  assert.equal(a.map[ymd(2)].dl.close, '00:00');
});
test('builder validator: garbage entries still drop with reasons; flat shape still rejected', () => {
  const map = {};
  for (let i = -1; i < 13; i++) {
    map[ymd(i)] = { dl: { open: '08:00', close: '23:00' }, dca: { open: '08:00', close: '22:00' } };
  }
  map[ymd(10)].dl.close = 'banana';
  const a = cronCache.analyzeParkHoursMap(map);
  assert.equal(a.ok, true, 'one bad far-out entry drops, the map still validates');
  assert.equal(a.dropped.length, 1);
  assert.match(a.dropped[0].reason, /close is not a recognizable time/);
  const flat = cronCache.analyzeParkHoursMap({ dl: { open: '08:00', close: '23:00' }, dca: { open: '08:00', close: '22:00' } });
  assert.equal(flat.ok, false, 'the Oct 22 flat-envelope shape stays rejected');
});

// --------------------------------------- generateschedule line parser
function extractGenHours() {
  const m = genSrc.match(/const _sMin =[\s\S]*?return null;\s*\};/);
  assert.ok(m, '_sMin/_sHours block not found in generateschedule.js');
  const factory = new Function('_hoursTxtS', 'normalizeCloseMin', m[0] + '\nreturn _sHours;');
  return factory;
}
test('generateschedule PARK_HOURS line parser: scaffold horizon minutes', () => {
  for (const f of FIXTURES) {
    const _sHours = extractGenHours()('Disneyland: ' + OPEN12 + ' - ' + f.close12 + '\nDisney California Adventure: 8:00 AM - 10:00 PM', normalizeCloseMin);
    const hrs = _sHours(/disneyland|\bDL\b/i);
    assert.deepEqual(hrs, { openMin: 480, closeMin: f.expect }, 'line close ' + f.close12);
  }
});

// ---------------------------------------------------- schedule engine
test('schedule engine: parseParkHoursForDate + deriveBlocks horizon', () => {
  for (const f of FIXTURES) {
    const arr = [{ dl: OPEN12 + '  ' + f.close12, dca: OPEN12 + '  10:00 PM' }];
    const parsed = engine.parseParkHoursForDate(arr, 0);
    assert.equal(parsed.DL.openMin, 480);
    assert.equal(parsed.DL.closeMin, f.expect, 'engine close ' + f.close12);
    assert.equal(parsed.DCA.closeMin, 1320);
    const blocks = engine.deriveBlocks({ startPark: 'DL', hop: null }, parsed);
    assert.equal(blocks[0].endMin, f.expect, 'day block runs to the real close');
  }
  // Dash-separated variant parses the same.
  const dash = engine.parseParkHoursForDate([{ dl: '8:00 AM - 1:00 AM', dca: '8:00 AM - 10:00 PM' }], 0);
  assert.equal(dash.DL.closeMin, 1500);
});

// --------------------------------------------------------- scaffold
test('scaffold headliner final-90 edge (incl. RSR) uses the real close', () => {
  for (const f of FIXTURES) {
    const closeMin = parkDayMinutes(OPEN, f.close).closeMin;
    assert.equal(scaffold.headlinerWindowOk(closeMin - 90, closeMin), true, 'edge start passes at close ' + f.close);
    assert.equal(scaffold.headlinerWindowOk(closeMin - 91, closeMin), false, 'one minute before the edge fails at close ' + f.close);
    // The historical hazard: a 1:25 PM headliner card must NOT pass the
    // final-90 check on a late-close night (with the collapsed pre-fix
    // close of 60 it passed everything).
    assert.equal(scaffold.headlinerWindowOk(805, closeMin), false, '1:25 PM is not a final-90 start at close ' + f.close);
  }
});
test('scaffold Toontown fireworks-night cutoff: late close proves the reopen', () => {
  const entry = { name: "Roger Rabbit's Car Toon Spin", land: "Mickey's Toontown" };
  // 10:30 PM start, after the 10 PM reopen threshold.
  assert.equal(scaffold.attractionHoursViolation(entry, 1350, 1440), null, 'midnight close: Toontown has reopened');
  assert.equal(scaffold.attractionHoursViolation(entry, 1350, 1500), null, '1 AM close: Toontown has reopened');
  const early = scaffold.attractionHoursViolation(entry, 1350, 1320);
  assert.ok(early && early.reason === 'land-closed', '10 PM close: Toontown stays closed after 8 PM');
});
test('scaffold run-to-close: skeleton horizon ends at the real close', () => {
  for (const f of FIXTURES) {
    const closeMin = parkDayMinutes(OPEN, f.close).closeMin;
    const sk = scaffold.buildSkeleton({ park: 'Disneyland', openMin: 480, closeMin, dayNum: 1, hasLL: false });
    assert.equal(sk.closeMin, closeMin);
    const ends = [];
    for (const s of sk.slots) {
      if (!s.window) continue;
      const wins = Array.isArray(s.window[0]) ? s.window : [s.window];
      for (const w of wins) ends.push(w[1]);
    }
    assert.equal(Math.max(...ends), closeMin - 5, 'final slot ends at close-5 for close ' + f.close);
  }
});

// ------------------------------------------------------ ride alerts
test('ride-alert monitor: post-midnight items stay upcoming until they happen', () => {
  const items = [{ h: 'Space Mountain', t: '12:30 AM', type: 'ride' }];
  const ev = monitor.evaluateRideEligibility({
    items, itemKeys: ['space mountain'], rideKey: 'space mountain', liveName: 'Space Mountain',
    heldReturns: [], dayIdx: 0, nowMin: 1380, // 11:00 PM
  });
  assert.equal(ev.doneAtMin, 1470, 'a 12:30 AM item is done at 1470 on the park-day clock');
  assert.equal(ev.eligible, true, 'still upcoming at 11 PM');
  assert.equal(ev.via, 'schedule');

  const control = monitor.evaluateRideEligibility({
    items: [{ h: 'Space Mountain', t: '10:30 PM', type: 'ride' }], itemKeys: ['space mountain'],
    rideKey: 'space mountain', liveName: 'Space Mountain', heldReturns: [], dayIdx: 0, nowMin: 1380,
  });
  assert.equal(control.doneAtMin, 1350);
  assert.equal(control.eligible, false, 'a 10:30 PM ride is done by 11 PM (unchanged)');

  const held = monitor.evaluateRideEligibility({
    items: [], itemKeys: [], rideKey: 'space mountain', liveName: 'Space Mountain',
    heldReturns: [{ ride: 'Space Mountain', day: 0, returnEnd: '1:00 AM' }], dayIdx: 0, nowMin: 1380,
  });
  assert.equal(held.doneAtMin, 1500, 'a held return ending 1:00 AM is done at 1500');
  assert.equal(held.eligible, true);
  assert.equal(held.via, 'booked-return');

  assert.equal(monitor.itemWindowEndMin({ ll: true, t: '11:00 PM - 12:30 AM' }, 1380), 1470, 'window end after midnight');
  assert.equal(monitor.itemWindowEndMin({ ll: true, t: '2:30 PM - 3:30 PM' }, 1380), 930, 'afternoon window unchanged');

  // The frame is relative to now, NOT a fixed early-morning threshold:
  // a 5:36 AM item read at 7:36 AM is a passed MORNING item and stays
  // done (the behavior test/ride-alert-upcoming-gate.test.mjs pins).
  const morning = monitor.evaluateRideEligibility({
    items: [{ h: 'Space Mountain', t: '5:36 AM', type: 'ride' }], itemKeys: ['space mountain'],
    rideKey: 'space mountain', liveName: 'Space Mountain', heldReturns: [], dayIdx: 0, nowMin: 456,
  });
  assert.equal(morning.doneAtMin, 336, 'an early item under 12h old keeps its raw reading');
  assert.equal(morning.eligible, false);
});

// ----------------------------------------------------- client mirrors
function sliceFn(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s !== -1, 'start marker not found: ' + startMarker);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, 'end marker not found: ' + endMarker);
  return src.slice(s, e);
}
test('client mirror (app.html): _tpcpCloseMinutesForDay agrees with the helper', () => {
  const src = sliceFn(appHtml, 'function _tpcpCloseMinutesForDay(dayIdx) {', '// Self-heal for a stranded onboarding');
  for (const f of FIXTURES) {
    const window = { _loadedTripData: { tripConfig: { days: [{ park: 'Disneyland', date: '2026-12-31' }] } } };
    const getParkHoursIntel = () => ({ '2026-12-31': { dl: { open: OPEN, close: f.close }, dca: { open: OPEN, close: '22:00' } } });
    const fn = eval(src + '\n_tpcpCloseMinutesForDay;');
    assert.equal(fn(0), f.expect, 'app completeness close for ' + f.close);
    assert.equal(fn(0), parkDayMinutes(OPEN, f.close).closeMin, 'matches the shared helper');
  }
});
test('client mirror (app.html): getParkHoursForDate park-open window agrees with the helper', () => {
  const line = appHtml.split('\n').find(l => l.startsWith('function getParkHoursForDate'));
  assert.ok(line, 'getParkHoursForDate not found');
  for (const f of FIXTURES) {
    const getParkHoursIntel = () => ({ '2026-12-31': { dl: { open: OPEN, close: f.close }, dca: { open: OPEN, close: '22:00' } } });
    const fn = eval(line + '\ngetParkHoursForDate;');
    const w = fn('2026-12-31', 'dl');
    assert.equal(w.open, 8);
    assert.equal(w.close, f.expect / 60, 'window close (decimal hours) for ' + f.close);
  }
});
test('client mirror (pretrip.html): _closeMinutesFor agrees with the helper', () => {
  const src = sliceFn(pretripHtml, 'function _closeMinutesFor(parkName) {', '// Honest failure at the day');
  for (const f of FIXTURES) {
    const tripConfig = { parkHours: [{ dl: OPEN12 + '  ' + f.close12, dca: OPEN12 + '  10:00 PM' }] };
    const idx = 0;
    const fn = eval(src + '\n_closeMinutesFor;');
    assert.equal(fn('Disneyland'), f.expect, 'pretrip completeness close for ' + f.close12);
    assert.equal(fn('Disneyland'), parkDayMinutes(OPEN, f.close).closeMin, 'matches the shared helper');
  }
});
