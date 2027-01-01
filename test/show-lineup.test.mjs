// Tests for the dated SHOWS lineup (Jan 2027 location watch, Claude
// msg 294 ruling on msg 291):
//   - the SHOWS section is a verified literal injected at TWO sites in
//     api/cron-cache.js; the two copies must stay deep-equal, and
//     DEFAULT_SHOWS in api/schedule-shows.js mirrors them;
//   - the Feb 19, 2027 transitions are REPLACE, not duplicate: World of
//     Color - Happiness! and Wondrous Journeys end Feb 18, 2027; the
//     original World of Color and Remember... Dreams Come True begin
//     Feb 19, 2027 -- disjoint windows, so no date ever sees both;
//   - The Muppets Take Carthay Circle is tipOnly (no published
//     showtimes): gated to [2027-02-19, verifyBy 2027-03-02], never
//     seated as a timed show by any consumer;
//   - Magic Happens returns May 25, 2027 as a DAYTIME parade: carried
//     for intel with no showtimes, never a nighttime pick;
//   - Autopia's catalog record (msg 294): operating, NO closure date
//     announced by Disney, and the CARB February 2029 gas-engine
//     deadline worded so it cannot be read as a closure date.
//
//   node --test test/show-lineup.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SHOWS, assignShowsAcrossDays, showRunsOn, showSeatAble } from '../api/schedule-shows.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CRON_SRC = fs.readFileSync(path.join(ROOT, 'api', 'cron-cache.js'), 'utf8');
const GEN_SRC = fs.readFileSync(path.join(ROOT, 'api', 'generateschedule.js'), 'utf8');
const SCAFFOLD_SRC = fs.readFileSync(path.join(ROOT, 'api', 'scaffold.js'), 'utf8');

function extractLiterals() {
  const out = [];
  const rx = /sections\.SHOWS = (\{[\s\S]*?\});/g;
  let m;
  while ((m = rx.exec(CRON_SRC)) !== null) out.push(JSON.parse(m[1]));
  return out;
}
const LITERALS = extractLiterals();
const LINEUP = LITERALS[0];
const byName = (n) => LINEUP.shows.find(s => s.name === n);

test('shows literal: both cron-cache injection sites carry the identical lineup', () => {
  assert.equal(LITERALS.length, 2, 'expected exactly 2 SHOWS literal injections');
  assert.deepEqual(LITERALS[1], LITERALS[0]);
});

test('shows literal: DEFAULT_SHOWS mirrors the injected lineup exactly', () => {
  assert.deepEqual(DEFAULT_SHOWS, LINEUP);
});

test('shows literal: the Feb 19, 2027 transitions replace, never duplicate', () => {
  const happy = byName('World of Color - Happiness!');
  const woc = byName('World of Color');
  assert.equal(happy.runsUntil, '2027-02-18');
  assert.equal(woc.runsFrom, '2027-02-19');
  const wj = byName('Wondrous Journeys');
  const rdtc = byName('Remember... Dreams Come True');
  assert.equal(wj.runsUntil, '2027-02-18');
  assert.equal(rdtc.runsFrom, '2027-02-19');
  // Disjoint on every date: exactly one of each pair runs.
  for (const d of ['2026-06-15', '2027-02-18', '2027-02-19', '2027-12-31']) {
    assert.notEqual(showRunsOn(happy, d), showRunsOn(woc, d), 'WoC pair overlaps/gaps on ' + d);
    assert.notEqual(showRunsOn(wj, d), showRunsOn(rdtc, d), 'fireworks pair overlaps/gaps on ' + d);
  }
  // The replacements inherit the slot (same park, type, showtime).
  assert.equal(woc.park, happy.park); assert.deepEqual(woc.showtimes, happy.showtimes);
  assert.equal(rdtc.park, wj.park); assert.equal(rdtc.type, 'fireworks'); assert.deepEqual(rdtc.showtimes, wj.showtimes);
});

test('shows literal: the Muppets show is tip-only, windowed, and unseatable', () => {
  const m = byName('The Muppets Take Carthay Circle');
  assert.ok(m, 'Muppets entry missing');
  assert.equal(m.park, 'DCA');
  assert.equal(m.tipOnly, true);
  assert.deepEqual(m.showtimes, []);
  assert.deepEqual(m.limitedTime, { since: '2027-02-19', verifyBy: '2027-03-02' });
  assert.equal(showSeatAble(m), false);
  // Gated from the Feb 19 debut; stops after verifyBy until re-verified.
  assert.equal(showRunsOn(m, '2027-02-18'), false);
  assert.equal(showRunsOn(m, '2027-02-19'), true);
  assert.equal(showRunsOn(m, '2027-03-02'), true);
  assert.equal(showRunsOn(m, '2027-03-03'), false);
  assert.equal(showRunsOn(m, null), false); // no date -> never named
});

test('shows literal: Magic Happens returns May 25, 2027 as a daytime parade', () => {
  const mh = byName('Magic Happens');
  assert.ok(mh, 'Magic Happens missing');
  assert.equal(mh.runsFrom, '2027-05-25');
  assert.equal(mh.daytime, true);
  assert.deepEqual(mh.showtimes, []);        // no evening times -> never seated at night
  assert.equal(showSeatAble(mh), false);
  assert.match(mh.note, /Encanto/);
  assert.equal(showRunsOn(mh, '2027-05-24'), false);
  assert.equal(showRunsOn(mh, '2027-05-25'), true);
});

const dcaDay = (dateISO) => ({ dayIndex: 0, dateISO, blocks: [{ park: 'DCA', startMin: 480, endMin: 1440 }], vip: null });
const dlDay = (dateISO) => ({ dayIndex: 0, dateISO, blocks: [{ park: 'DL', startMin: 480, endMin: 1440 }], vip: null });
const names = (a) => (a[0] || []).map(s => s.name);

test('assignment: the DCA spectacular swaps editions on Feb 19, 2027', () => {
  const before = names(assignShowsAcrossDays({ days: [dcaDay('2027-02-13')], showsData: LINEUP }));
  assert.ok(before.includes('World of Color - Happiness!'), JSON.stringify(before));
  assert.ok(!before.includes('World of Color'), JSON.stringify(before));
  const after = names(assignShowsAcrossDays({ days: [dcaDay('2027-02-25')], showsData: LINEUP }));
  assert.ok(after.includes('World of Color'), JSON.stringify(after));
  assert.ok(!after.includes('World of Color - Happiness!'), JSON.stringify(after));
});

test('assignment: the DL fireworks swap on Feb 19, 2027 (Sat+Sun trips)', () => {
  // Two-day trips: on one DL night Fantasmic (9:00 PM) sits inside the
  // 45-minute gap of the 9:35 PM fireworks, so the fireworks land on the
  // other night -- assert across the whole trip, as the engine runs it.
  const dlDay2 = (dateISO) => ({ dayIndex: 1, dateISO, blocks: [{ park: 'DL', startMin: 480, endMin: 1440 }], vip: null });
  const allNames = (a) => [...(a[0] || []), ...(a[1] || [])].map(s => s.name);
  const before = allNames(assignShowsAcrossDays({ days: [dlDay('2027-02-13'), dlDay2('2027-02-14')], showsData: LINEUP }));
  assert.ok(before.includes('Wondrous Journeys'), JSON.stringify(before));
  assert.ok(!before.includes('Remember... Dreams Come True'), JSON.stringify(before));
  const after = allNames(assignShowsAcrossDays({ days: [dlDay('2027-02-20'), dlDay2('2027-02-21')], showsData: LINEUP }));
  assert.ok(after.includes('Remember... Dreams Come True'), JSON.stringify(after));
  assert.ok(!after.includes('Wondrous Journeys'), JSON.stringify(after));
});

test('assignment: tip-only and daytime entries are never seated, on any date', () => {
  for (const d of ['2027-02-19', '2027-02-25', '2027-03-02']) {
    const a = names(assignShowsAcrossDays({ days: [dcaDay(d)], showsData: LINEUP }));
    assert.ok(!a.some(n => /Muppets/.test(n)), 'Muppets seated on ' + d);
  }
  const mh = names(assignShowsAcrossDays({ days: [dlDay('2027-05-26')], showsData: LINEUP }));
  assert.ok(!mh.includes('Magic Happens'), 'daytime parade seated as a nighttime show');
});

test('consumers: generateschedule gates picks and tips on the day date; scaffold never seats a tip', () => {
  // Show-slot picks: seatable AND running on this day's date.
  assert.match(GEN_SRC, /showSeatAble\(s\) && showRunsOn\(s, _parkDateISO\)/);
  // The tip block: tipOnly entries reach the model only in-window.
  assert.match(GEN_SRC, /s\.tipOnly && showRunsOn\(s, _parkDateISO\)/);
  assert.match(GEN_SRC, /LIMITED-TIME TIP FOR THIS DAY/);
  // Deterministic backfill: a tipOnly / timeless entry is never the show.
  assert.match(SCAFFOLD_SRC, /!s\.tipOnly && s\.hasTimes !== false/);
});

test('autopia: the catalog record separates the two dates (msg 294)', () => {
  const m = CRON_SRC.match(/\{ id: 'autopia',[^}]*\}/);
  assert.ok(m, 'autopia seed entry missing');
  const entry = m[0];
  assert.match(entry, /status: 'operating'/);
  assert.match(entry, /NO closure date/);
  assert.match(entry, /February 2029/);
  assert.match(entry, /NOT a closure date/);
  assert.doesNotMatch(entry, /early-2027 closure|expected to close/i);
});
