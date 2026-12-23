// Fill-note copy suite (Dec 23, 2026).
//
// The defect this suite exists to keep dead: the deterministic catalog
// fill in api/scaffold.js stamped every filled ride card's note with the
// engine's internal selection rationale -- 'Top standby-saver from the
// verified attraction list.' -- and the app renders that note under
// "Tips & details", so the rationale showed to guests as a tip. Beau
// flagged it from device screenshots (Dec 23, 2026): it makes no sense
// as a tip. The ruled replacement builds the note from the pick's own
// data: the fill sorts candidates by typicalPeakWait descending, so the
// note states that ride's real peak line in guest language; a pick with
// no peak data gets the no-number fallback.
//
// Coverage:
//   (1) a fresh-pool filled ride card's note carries its pick's peak
//       number in the new wording, exactly;
//   (2) no note the backfill generates (fresh pick, prior-day encore,
//       same-day encore) contains 'standby-saver' or 'verified
//       attraction list', and neither literal survives anywhere in
//       api/scaffold.js (shipped code);
//   (3) the no-peak-data fallback wording, for a zero and for a missing
//       typicalPeakWait.
//
// Against pre-fix main this suite fails on (1), (2), and (3) -- the
// negative control, run and recorded in the build log
// (~/workspace/tpcp-cache-watch/standby-saver-note-build.md).
//
//   node --test test/fill-note-copy.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { deterministicBackfill, normName } from '../api/scaffold.js';

const entry = (name, typicalPeakWait, extra) => {
  const e = { name, park: 'Disneyland', land: 'Testland', status: 'operating' };
  if (typicalPeakWait !== undefined) e.typicalPeakWait = typicalPeakWait;
  return Object.assign(e, extra || {});
};
const rideSlot = (window) => ({ type: 'ride', park: 'Disneyland', window: window || [840, 900] });
const baseCtx = (catalog, extra) => Object.assign({
  catalog, venues: [], closedNames: [], closedVenueNames: [],
  usedRideKeys: new Set(), usedNames: new Set(),
  priorRideKeys: new Set(), todayRideKeys: new Set(), encoredRideKeys: new Set(),
  bannedKeys: new Set(), closeMin: 1440, shows: [], priorShows: [], diningDetails: {},
}, extra || {});

test('fill note: a fresh-pool pick note carries the pick peak number in the new wording', () => {
  const card = deterministicBackfill(rideSlot(), baseCtx([entry('Beta Boats', 30), entry('Alpha Coaster', 75)]));
  assert.ok(card && card.type === 'ride', 'a ride card was filled');
  assert.equal(card.h, 'Alpha Coaster', 'the highest-peak ride earns the slot');
  assert.equal(card.n, 'Lines here can build to about 75 min at peak — getting it in now beats that wait.');
});

test('fill note: no generated note carries the old rationale copy, and the literals are gone from shipped code', () => {
  const notes = [];
  // Fresh-pool pick.
  const fresh = deterministicBackfill(rideSlot(), baseCtx([entry('Alpha Coaster', 75)]));
  assert.ok(fresh, 'fresh-pool fill produced a card');
  notes.push(fresh.n);
  // Prior-day encore: fresh pool exhausted (the only catalog ride already
  // used on an earlier day), the repeat branch fills the slot.
  const alphaKey = normName('Alpha Coaster');
  const encore = deterministicBackfill(rideSlot(), baseCtx([entry('Alpha Coaster', 75)], {
    usedRideKeys: new Set([alphaKey]), priorRideKeys: new Set([alphaKey]),
  }));
  assert.ok(encore, 'prior-day encore fill produced a card');
  notes.push(encore.n);
  // Same-day encore: the ride was already placed today and nothing else
  // is placeable.
  const sameDay = deterministicBackfill(rideSlot(), baseCtx([entry('Alpha Coaster', 75)], {
    usedRideKeys: new Set([alphaKey]), todayRideKeys: new Set([alphaKey]),
  }));
  assert.ok(sameDay, 'same-day encore fill produced a card');
  notes.push(sameDay.n);
  for (const n of notes) {
    assert.ok(!/standby-saver/i.test(n), 'note carries the old rationale copy: ' + n);
    assert.ok(!/verified attraction list/i.test(n), 'note carries the old rationale copy: ' + n);
  }
  const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'api', 'scaffold.js'), 'utf8');
  assert.ok(!src.includes('standby-saver'), "api/scaffold.js still contains 'standby-saver'");
  assert.ok(!src.includes('verified attraction list'), "api/scaffold.js still contains 'verified attraction list'");
});

test('fill note: a pick with no peak data gets the fallback wording', () => {
  const zero = deterministicBackfill(rideSlot(), baseCtx([entry('Gamma Wheel', 0)]));
  assert.ok(zero && zero.type === 'ride', 'a ride card was filled');
  assert.equal(zero.n, 'Lines here build through the day — getting it in now beats the later wait.');
  const missing = deterministicBackfill(rideSlot(), baseCtx([entry('Delta Falls', undefined)]));
  assert.ok(missing && missing.type === 'ride', 'a ride card was filled');
  assert.equal(missing.n, 'Lines here build through the day — getting it in now beats the later wait.');
});
