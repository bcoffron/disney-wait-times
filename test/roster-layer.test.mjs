// Tests for the owned roster layer (Claude msg 230, Dec 2026):
// api/lib/roster.js is the owned list every dining / character build merges
// in -- the roster decides which venues and meets exist, where they are,
// and what class they carry; the model enriches only.
//
// Coverage:
//   - roster contents as ruled (Bountiful Valley Brews pinned bar/lounge,
//     Sequoia Perch hotel-intel only, the 9 item-35 venues restored, the
//     Avengers Campus meets + Billie Doe limited-time, the Tomorrowland
//     Fantastic Four entry suspended not deleted);
//   - the three build merges (dining harvest, catalog venues, characters);
//   - the dining shrink floor: fixed at 25, checked against the raw
//     harvest BEFORE the roster merge (Claude msg 232 decoupled it from
//     the roster; the roster+18 derivation is gone);
//   - scheduler enforcement: pickCharacterMeet honors suspension, park,
//     and the [since, verifyBy] window against the day's date;
//   - the limited-time card note on the deterministic character card;
//   - handler level: a dining build stores the roster venues and still
//     rejects a shrunken harvest; a character build stores the roster's
//     version of the meets.
//
//   node --test test/roster-layer.test.mjs
import { register } from 'node:module';
register('./stub-hooks.mjs', import.meta.url);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ROSTER_VERSION, ROSTER_VENUES, ROSTER_CHARACTERS, LIMITED_TIME_CARD_NOTE,
  rosterNameKey, rosterParkVenues, rosterVenueLookup,
  mergeRosterIntoDiningVenues, mergeRosterIntoCatalogVenues,
  mergeRosterIntoCharacters, characterPlaceableOn, characterCoversAnyDate,
} from '../api/lib/roster.js';
import { pickCharacterMeet, buildSkeleton, deterministicBackfill } from '../api/scaffold.js';

process.env.CRON_SECRET = ['test', 'secret'].join('-');
process.env.ADMIN_KEY = 'test-admin';
process.env.ANTHROPIC_API_KEY = ['test', 'key'].join('-');

const handler = (await import('../api/cron-cache.js')).default;
const CRON_SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'api', 'cron-cache.js'), 'utf8');

// ---- roster contents --------------------------------------------------------

test('roster: versioned, and the ruled venue entries are present with their pins', () => {
  assert.ok(Number.isInteger(ROSTER_VERSION) && ROSTER_VERSION === 7);
  const byName = new Map(ROSTER_VENUES.map(v => [rosterNameKey(v.name), v]));
  const bvb = byName.get('bountiful valley brews');
  assert.ok(bvb, 'Bountiful Valley Brews missing');
  assert.equal(bvb.service, 'lounge');            // pinned bar/lounge -- NOT meal-eligible QS
  assert.equal(bvb.reservationPolicy, 'never_meal');
  assert.equal(bvb.park, 'DCA');
  const perch = byName.get('sequoia perch');
  assert.ok(perch, 'Sequoia Perch missing');
  assert.equal(perch.scope, 'hotel-intel');       // hotel intel only
  const restored = ['Golden Horseshoe', 'Stage Door Cafe', 'Tropical Hideaway', 'Mint Julep Bar',
    'Fiddler, Fifer and Practical Cafe', 'Shawarma Palace', 'Ghirardelli Soda Fountain and Chocolate Shop',
    'Paradise Garden Grill', 'Studio Catering Co.'];
  for (const n of restored) assert.ok(byName.has(rosterNameKey(n)), 'restored venue missing: ' + n);
  // Hotel-intel entries never count as park venues.
  assert.equal(rosterParkVenues().length, 12);
  assert.ok(!rosterParkVenues().some(v => v.name === 'Sequoia Perch'));
});

test('roster: character entries carry the ruled statuses and verify-by dates', () => {
  const f4 = ROSTER_CHARACTERS.filter(c => c.name === 'Fantastic Four');
  assert.equal(f4.length, 2); // active DCA + suspended DL -- suspended, not deleted
  const active = f4.find(c => c.status === 'active');
  assert.equal(active.park, 'DCA');
  assert.equal(active.location, 'Avengers Campus');
  assert.deepEqual(active.limitedTime, { since: '2026-11-20', verifyBy: '2027-01-03' });
  const susp = f4.find(c => c.status === 'suspended');
  assert.equal(susp.park, 'DL');
  assert.equal(susp.location, 'Tomorrowland');
  for (const n of ['Bucky Barnes', 'Yelena Belova']) {
    const c = ROSTER_CHARACTERS.find(x => x.name === n);
    assert.ok(c, n + ' missing');
    assert.equal(c.park, 'DCA');
    assert.deepEqual(c.limitedTime, { since: '2026-11-27', verifyBy: '2027-01-03' });
  }
  const doom = ROSTER_CHARACTERS.find(c => c.name === 'Doctor Doom');
  assert.ok(doom, 'Doctor Doom missing');
  assert.equal(doom.category, 'marvel');
  assert.equal(doom.park, 'DCA');
  assert.equal(doom.location, 'Avengers Campus');
  assert.equal(doom.status, 'active');
  assert.deepEqual(doom.limitedTime, { since: '2026-12-11', verifyBy: '2027-01-03' });
  const billie = ROSTER_CHARACTERS.find(c => c.name === 'Billie Doe');
  assert.ok(billie);
  assert.equal(billie.park, 'DL');
  assert.equal(billie.location, 'Big Thunder Trail');
  assert.deepEqual(billie.limitedTime, { since: '2026-11-20', verifyBy: '2027-01-03' });
  // Msg 238: the guest-facing card carries no weekday claim (the scheduler
  // ignores weekdays; the Tue/Fri/Sun pattern stays in the watch's notes).
  assert.equal(billie.notes, 'Meet Billie Doe from Hexed along Big Thunder Trail, between Frontierland and Fantasyland. She appears on select days only; confirm availability and times in the Disneyland app.');
  assert.equal(LIMITED_TIME_CARD_NOTE, 'Limited time — confirm in the Disneyland app.');
});

test('roster: Jan 2027 watch -- Bluey and Bingo debut entry (msg 294)', () => {
  const bluey = ROSTER_CHARACTERS.find(c => c.name === 'Bluey and Bingo');
  assert.ok(bluey, 'Bluey and Bingo missing');
  // The category is the onboarding tile a Bluey guest picks: Mickey &
  // Friends = 'classic' (Disney Junior preschool), NOT 'pixar'.
  assert.equal(bluey.category, 'classic');
  assert.equal(bluey.park, 'DCA');
  assert.equal(bluey.location, 'Stage 17, Hollywood Land');
  assert.equal(bluey.status, 'active');
  assert.equal(bluey.since, '2027-05-25');       // debut date, top-level
  assert.equal(bluey.limitedTime, undefined);    // a debut is not an ending
  // Debut gating: never placeable before May 25, 2027; no upper bound.
  assert.equal(characterPlaceableOn(bluey, '2027-05-24'), false);
  assert.equal(characterPlaceableOn(bluey, '2027-05-25'), true);
  assert.equal(characterPlaceableOn(bluey, '2028-06-01'), true);
  assert.equal(characterCoversAnyDate(bluey, ['2027-03-01', '2027-03-02']), false);
  assert.equal(characterCoversAnyDate(bluey, ['2027-03-01', '2027-05-25']), true);
});

test('roster: Jan 2027 watch -- Downtown Disney intel entries (msg 294)', () => {
  const byName = new Map(ROSTER_VENUES.map(v => [rosterNameKey(v.name), v]));
  // All five DTD venues are recorded with dtd-intel scope -- and intel
  // scope means they NEVER count as park venues.
  for (const n of ['Gordon Ramsay at The Carnaby', 'Bopo Go!', 'Arthur & Sons Steakhouse', "Pearl's Roadside BBQ", "Porto's Bakery & Cafe"]) {
    const v = byName.get(rosterNameKey(n));
    assert.ok(v, n + ' missing');
    assert.equal(v.scope, 'dtd-intel', n + ' scope');
    assert.equal(v.land, 'Downtown Disney');
  }
  assert.equal(rosterParkVenues().length, 12);
  assert.ok(!rosterParkVenues().some(v => v.scope === 'dtd-intel'));
  // The three unopened venues record the announced timeframe exactly:
  // opening 2027, date TBA -- and no month anywhere.
  for (const n of ['Bopo Go!', 'Arthur & Sons Steakhouse', "Pearl's Roadside BBQ"]) {
    const v = byName.get(rosterNameKey(n));
    assert.match(v.note, /Opening 2027, date TBA/);
    assert.match(v.note, /never placed in a plan/);
    assert.doesNotMatch(v.note, /\b(January|February|March|April|May|June|July|August|September|October|November|December) 2027\b/);
  }
  // The rename REPLACED the name; the old name survives only as an alias
  // and still resolves to the renamed entry.
  const arthur = byName.get(rosterNameKey('Arthur & Sons Steakhouse'));
  assert.deepEqual(arthur.aliases, ['Arthur & Sons Steak and Bourbon']);
  assert.equal(rosterVenueLookup('Arthur & Sons Steak and Bourbon'), arthur);
  assert.equal(rosterVenueLookup('Arthur & Sons Steakhouse'), arthur);
  assert.equal(rosterVenueLookup('Blue Bayou Restaurant'), null);
  // Gordon Ramsay: reservation channels in the ruled order, app first --
  // and the note states the replacement of the July OpenTable-only record.
  const carnaby = byName.get(rosterNameKey('Gordon Ramsay at The Carnaby'));
  assert.deepEqual(carnaby.reservationOptions, ['Disneyland app', 'OpenTable', 'restaurant website']);
  assert.match(carnaby.note, /REPLACES the July 2026 record/);
  // Porto's: ONLY the three ruled facts. No "not 2027", no inferred year.
  const portos = byName.get(rosterNameKey("Porto's Bakery & Cafe"));
  assert.match(portos.note, /No opening timeframe announced/);
  assert.match(portos.note, /not on Disney's 2027 list/);
  assert.match(portos.note, /building permit on Dec 2, 2026/);
  assert.doesNotMatch(portos.note, /not 2027/i);
  assert.doesNotMatch(portos.note, /2028/);
});

test('floor: fixed at 25 in the builder, decoupled from the roster (msg 232)', () => {
  // Msg 230 anchored the floor to the roster; msg 232 replaced that
  // reading: a fixed floor for gross failures, set below normal variance
  // against the ~31-venue healthy harvest. Roster growth must not move a
  // harvest guard, so the derivation is gone from both files.
  assert.match(CRON_SRC, /const DINING_MIN_VENUES = 25;/);
  assert.doesNotMatch(CRON_SRC, /rosterDiningFloor/);
});

// ---- dining merge -----------------------------------------------------------

test('dining merge: dropped roster venues are restored; roster park/land/resv win; enrichment survives', () => {
  const harvest = [
    { name: 'The Golden Horseshoe', park: 'DCA', land: 'Wrong Land', resv: 'required', topPick: 'Model pick', kids: 'Kid option', veg: null, vegan: null, gf: null },
    { name: 'Blue Bayou Restaurant', park: 'DL', land: 'New Orleans Square', resv: 'required', topPick: 'Monte Cristo', kids: '', veg: null, vegan: null, gf: null },
  ];
  const out = mergeRosterIntoDiningVenues(harvest);
  const names = out.map(v => rosterNameKey(v.name));
  assert.equal(new Set(names).size, names.length, 'merge produced a duplicate');
  const gh = out.find(v => rosterNameKey(v.name) === 'golden horseshoe');
  assert.equal(gh.park, 'DL');                    // roster wins over the harvest's wrong park
  assert.equal(gh.land, 'Frontierland');
  assert.equal(gh.resv, 'walkup');
  assert.equal(gh.topPick, 'Model pick');         // model enrichment kept
  for (const n of ['Stage Door Cafe', 'Tropical Hideaway', 'Mint Julep Bar', 'Shawarma Palace', 'Paradise Garden Grill', 'Studio Catering Co.']) {
    assert.ok(names.includes(rosterNameKey(n)), 'not restored: ' + n);
  }
  const bvb = out.find(v => v.name === 'Bountiful Valley Brews');
  assert.ok(bvb);
  assert.equal(bvb.resv, 'never_meal');
  assert.ok(!names.includes('sequoia perch'), 'hotel-intel venue leaked into the dining list');
});

// ---- catalog merge ----------------------------------------------------------

const classifyStub = () => ({ service: 'quickservice', walkupEase: 'easy' });

test('catalog merge: the Bountiful Valley Brews pin beats a quick-service harvest classification', () => {
  const harvested = [{ id: 'bountiful_valley_brews', name: 'Bountiful Valley Brews', park: 'DCA', land: 'Performance Corridor', service: 'quickservice', reservationPolicy: 'walkup', walkupEase: 'easy' }];
  const { venues, applied } = mergeRosterIntoCatalogVenues(harvested, classifyStub);
  const bvb = venues.find(v => v.name === 'Bountiful Valley Brews');
  assert.equal(bvb.service, 'lounge');
  assert.equal(bvb.reservationPolicy, 'never_meal');
  assert.equal(bvb.rosterPinned, true);
  assert.ok(applied.includes('Bountiful Valley Brews'));
});

test('catalog merge: an empty harvest still yields the full roster, hotel-intel excluded', () => {
  const { venues, injected } = mergeRosterIntoCatalogVenues([], classifyStub);
  assert.equal(venues.length, 12);
  assert.equal(injected.length, 12);
  const bvb = venues.find(v => v.name === 'Bountiful Valley Brews');
  assert.equal(bvb.service, 'lounge'); // injected with the pin, not the classifier default
  const mkt = venues.find(v => v.name === 'Magic Key Terrace');
  assert.equal(mkt.exclude, true);
  const sdc = venues.find(v => v.name === 'Stage Door Cafe');
  assert.equal(sdc.reservationPolicy, 'never_meal');
  assert.ok(!venues.some(v => v.name === 'Sequoia Perch'));
});

// ---- character merge --------------------------------------------------------

const MODEL_CHARS = [
  { name: 'Fantastic Four', category: 'marvel', park: 'DL', location: 'Tomorrowland', notes: 'Model tip.' },
  { name: 'Mickey Mouse', category: 'classic', park: 'DL', location: 'Town Square', notes: 'Model tip.' },
  { name: 'Spider-Man', category: 'marvel', park: 'DCA', location: 'Avengers Campus', notes: 'Model tip.' },
];

test('character merge: the roster decides -- Tomorrowland F4 suspended, DCA F4 active, new meets added', () => {
  const out = mergeRosterIntoCharacters(MODEL_CHARS);
  const f4dl = out.find(c => c.name === 'Fantastic Four' && c.park === 'DL');
  assert.ok(f4dl, 'the suspended Tomorrowland entry must stay in the data');
  assert.equal(f4dl.status, 'suspended');
  const f4dca = out.find(c => c.name === 'Fantastic Four' && c.park === 'DCA');
  assert.ok(f4dca);
  assert.equal(f4dca.status, 'active');
  assert.deepEqual(f4dca.limitedTime, { since: '2026-11-20', verifyBy: '2027-01-03' });
  for (const n of ['Bucky Barnes', 'Yelena Belova', 'Billie Doe', 'Doctor Doom']) {
    assert.ok(out.some(c => c.name === n && c.status === 'active'), n + ' not added');
  }
  const mickey = out.find(c => c.name === 'Mickey Mouse');
  assert.deepEqual(mickey, MODEL_CHARS[1]); // unrostered model entries pass through untouched
});

test('character merge: a model entry at the roster location keeps its enrichment, takes roster truth', () => {
  const out = mergeRosterIntoCharacters([
    { name: 'Fantastic Four', category: 'marvel', park: 'DCA', location: 'Somewhere vague', notes: 'Model times and tips.', typicalWait: 25 },
  ]);
  const f4 = out.find(c => c.name === 'Fantastic Four' && c.park === 'DCA');
  assert.equal(f4.location, 'Avengers Campus');   // roster decides where
  assert.equal(f4.notes, 'Model times and tips.'); // model fills times/tips
  assert.equal(f4.typicalWait, 25);
  assert.equal(f4.rosterPinned, true);
});

// ---- window enforcement -----------------------------------------------------

test('windows: placeable only inside [since, verifyBy]; suspended never', () => {
  const f4 = ROSTER_CHARACTERS.find(c => c.name === 'Fantastic Four' && c.status === 'active');
  assert.equal(characterPlaceableOn(f4, '2026-11-19'), false); // before the run began
  assert.equal(characterPlaceableOn(f4, '2026-11-20'), true);
  assert.equal(characterPlaceableOn(f4, '2027-01-03'), true);  // verify-by day itself
  assert.equal(characterPlaceableOn(f4, '2027-01-04'), false); // past verify-by: stops until re-verified
  const susp = ROSTER_CHARACTERS.find(c => c.status === 'suspended');
  assert.equal(characterPlaceableOn(susp, '2026-12-10'), false);
  assert.equal(characterPlaceableOn({ name: 'Mickey Mouse' }, '2026-12-10'), true);
  assert.equal(characterCoversAnyDate(f4, ['2027-01-04', '2027-01-05']), false);
  assert.equal(characterCoversAnyDate(f4, ['2027-01-03', '2027-01-04']), true);
});

test('scheduler: pickCharacterMeet honors park, suspension, and the verify-by window', () => {
  const pool = mergeRosterIntoCharacters(MODEL_CHARS);
  // In-window DCA day (Spider-Man already met earlier in the trip): the
  // Fantastic Four meet is pickable, flagged limited-time.
  const inWindow = pickCharacterMeet(pool, ['marvel'], ['Disney California Adventure'], ['Meet Spider-Man'], null, '2026-12-10');
  assert.ok(inWindow);
  assert.equal(inWindow.name, 'Fantastic Four');
  assert.ok(inWindow.limitedTime);
  // Past verify-by: the F4 meet is gone with the other limited-time meets.
  const expired = pickCharacterMeet(pool, ['marvel'], ['Disney California Adventure'], ['Meet Spider-Man'], null, '2027-01-04');
  assert.ok(!expired || expired.name !== 'Fantastic Four');
  // DL-only day: the meet moved parks -- a Disneyland day can no longer include it,
  // and the suspended Tomorrowland form is never placed.
  const dlDay = pickCharacterMeet(pool, ['marvel'], ['Disneyland'], [], null, '2026-12-10');
  assert.equal(dlDay, null);
  // Billie Doe is pickable on a DL day inside her window (Mickey already
  // met), gone after verify-by.
  const billie = pickCharacterMeet(pool, [], ['Disneyland'], ['Meet Mickey Mouse'], null, '2026-12-10');
  assert.ok(billie && billie.name === 'Billie Doe');
  const billieLate = pickCharacterMeet(pool, [], ['Disneyland'], ['Meet Mickey Mouse'], null, '2027-01-04');
  assert.ok(!billieLate || billieLate.name !== 'Billie Doe');
});

test('scheduler: the character slot carries the limited-time flag and the card-note instruction', () => {
  const sk = buildSkeleton({
    park: 'Disneyland', openMin: 480, closeMin: 1440, hasLL: false, dayNum: 1,
    charMeet: { name: 'Billie Doe', park: 'Disneyland', land: 'Big Thunder Trail', category: '', priority: 'mustDo', limitedTime: { since: '2026-11-20', verifyBy: '2026-12-18' } },
  });
  const slot = sk.slots.find(s => s.type === 'character');
  assert.ok(slot, 'no character slot built');
  assert.deepEqual(slot.meetLimitedTime, { since: '2026-11-20', verifyBy: '2026-12-18' });
  assert.ok(slot.role.includes(LIMITED_TIME_CARD_NOTE), 'slot role must instruct the card note');
});

test('cards: the deterministic character card carries the limited-time note', () => {
  const card = deterministicBackfill(
    { type: 'character', park: 'Disneyland', window: [630, 695], meetName: 'Billie Doe', meetLand: 'Big Thunder Trail', meetPriority: 'mustDo', meetLimitedTime: { since: '2026-11-20', verifyBy: '2026-12-18' } },
    {}
  );
  assert.ok(card && card.type === 'character');
  assert.ok(card.n.includes(LIMITED_TIME_CARD_NOTE), 'card note missing the limited-time note: ' + card.n);
  const plain = deterministicBackfill(
    { type: 'character', park: 'Disneyland', window: [630, 695], meetName: 'Mickey Mouse', meetLand: 'Town Square', meetPriority: 'mustDo' },
    {}
  );
  assert.ok(plain && !plain.n.includes(LIMITED_TIME_CARD_NOTE));
});

// ---- handler level ----------------------------------------------------------

let anthropicScript = [];
globalThis.fetch = async function (url, opts) {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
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
  anthropicScript = script.slice();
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
async function runKey(key) {
  const res = mockRes();
  await handler({ method: 'GET', headers: { authorization: 'Bearer ' + process.env.CRON_SECRET }, query: { key, force: '1' } }, res);
  return res;
}
function stored(pathname) {
  const e = globalThis.__blobState.blobs.get(pathname);
  return e ? JSON.parse(e.body) : null;
}
function resp(text, stopReason) {
  return { content: [{ type: 'text', text }], stop_reason: stopReason, usage: { input_tokens: 500, output_tokens: 700, server_tool_use: { web_search_requests: 2 } } };
}

const FORTY_VENUES = [
  'Blue Bayou Restaurant', 'Cafe Orleans', 'Carnation Cafe', 'River Belle Terrace', 'Plaza Inn',
  'Alien Pizza Planet', 'Bengal Barbecue', 'The Golden Horseshoe', 'Hungry Bear Restaurant', "Tiana's Palace",
  'Docking Bay 7 Food and Cargo', 'Ronto Roasters', "Oga's Cantina", 'French Market Restaurant', 'Harbour Galley',
  'Jolly Holiday Bakery Cafe', 'Refreshment Corner', 'Rancho del Zocalo Restaurante', 'Troubadour Tavern', 'Edelweiss Snacks',
  'Carthay Circle Restaurant', 'Wine Country Trattoria', 'Lamplight Lounge', "Flo's V8 Cafe", 'Award Wieners',
  'Corn Dog Castle', 'Paradise Garden Grill', 'Boardwalk Pizza and Pasta', 'Smokejumpers Grill', 'Aunt Cass Cafe',
  'Cocina Cucamonga Mexican Grill', 'Lucky Fortune Cookery', 'Sonoma Terrace', 'Schmoozies', 'Fairfax Market',
  'Cozy Cone Motel', "Rita's Baja Blenders", 'Mendocino Terrace', 'Ghirardelli Soda Fountain', "Kat Saka's Kettle",
];
function diningPayload(names) {
  return '```json\n' + JSON.stringify({ venues: names.map((name, i) => ({ name, park: i % 2 ? 'DCA' : 'DL', land: 'Some Land', resv: 'walkup', topPick: 'Signature item', kids: 'Kid option', veg: null, vegan: null, gf: null })) }) + '\n```';
}

test('handler dining: a healthy build stores the roster venues with roster truth', async () => {
  reset([resp(diningPayload(FORTY_VENUES), 'end_turn')]);
  const res = await runKey('dining_intel_dl');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/dining_intel_dl.json');
  assert.ok(blob);
  // Bountiful Valley Brews enters marked never_meal, at its roster land --
  // even though the model never listed it.
  assert.ok(blob.data.includes('Bountiful Valley Brews [DCA, Performance Corridor] RESV=never_meal'), blob.data.split('\n').filter(l => l.includes('Bountiful')).join('|'));
  // The harvest's own "The Golden Horseshoe" (wrong park/land in the fixture
  // rotation) is corrected to the roster's DL / Frontierland / walkup.
  assert.ok(blob.data.includes('The Golden Horseshoe [DL, Frontierland] RESV=walkup'));
  assert.ok(!blob.data.includes('Sequoia Perch'));
  const storedNames = blob.venues.map(v => rosterNameKey(v.name));
  for (const v of rosterParkVenues()) assert.ok(storedNames.includes(rosterNameKey(v.name)), 'stored list missing roster venue ' + v.name);
});

test('handler dining: a shrunken harvest is rejected against the fixed floor, checked BEFORE the roster merge', async () => {
  reset([resp(diningPayload(FORTY_VENUES.slice(0, 20)), 'end_turn')]);
  const res = await runKey('dining_intel_dl');
  assert.equal(res.statusCode, 500, JSON.stringify(res.body));
  assert.match(JSON.stringify(res.body), /rejected: shrank \(20 venues < floor 25\)/);
  assert.equal(globalThis.__blobState.blobs.has('twize/dining_intel_dl.json'), false);
  // ORDER PIN (msg 232): the roster merge would pad this same harvest to
  // 31 stored venues (20 + 11 roster additions) -- above the floor. The
  // rejection above therefore proves the floor judges the raw harvest
  // BEFORE the merge; checked after, roster entries would pad a shrunken
  // harvest past the guard.
  const padded = mergeRosterIntoDiningVenues(FORTY_VENUES.slice(0, 20).map((name) => ({ name, park: 'DL', land: 'Some Land', resv: 'walkup' })));
  assert.equal(padded.length, 31);
});

test('handler character: the stored roster is the roster\u2019s version of the meets', async () => {
  const modelJson = JSON.stringify({ characters: [
    { name: 'Fantastic Four', category: 'marvel', park: 'DL', location: 'Tomorrowland', notes: 'Model tip.' },
    { name: 'Mickey Mouse', category: 'classic', park: 'DL', location: 'Town Square', notes: 'Model tip.' },
    { name: 'Minnie Mouse', category: 'classic', park: 'DL', location: 'Town Square', notes: 'Model tip.' },
    { name: 'Rey', category: 'star_wars', park: 'DL', location: "Star Wars: Galaxy's Edge", notes: 'Model tip.' },
    { name: 'Chewbacca', category: 'star_wars', park: 'DL', location: "Star Wars: Galaxy's Edge", notes: 'Model tip.' },
    { name: 'Ariel', category: 'princess', park: 'DL', location: 'Fantasy Faire', notes: 'Model tip.' },
  ] });
  reset([resp('```json\n' + modelJson + '\n```', 'end_turn')]);
  const res = await runKey('character_intel');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const blob = stored('twize/character_intel.json');
  assert.ok(blob && blob.data && Array.isArray(blob.data.characters));
  const chars = blob.data.characters;
  const f4dl = chars.find(c => c.name === 'Fantastic Four' && c.park === 'DL');
  assert.ok(f4dl && f4dl.status === 'suspended', 'Tomorrowland F4 must be stored suspended');
  const f4dca = chars.find(c => c.name === 'Fantastic Four' && c.park === 'DCA');
  assert.ok(f4dca && f4dca.status === 'active' && f4dca.limitedTime && f4dca.limitedTime.verifyBy === '2027-01-03');
  for (const n of ['Bucky Barnes', 'Yelena Belova', 'Billie Doe', 'Doctor Doom']) assert.ok(chars.some(c => c.name === n), n + ' not in stored roster');
  // Jan 2027 (msg 294): Bluey and Bingo are stored with their debut date
  // stamped as a top-level since (no limitedTime -- a debut is not an
  // ending), so date-aware consumers gate them until May 25, 2027.
  const bluey = chars.find(c => c.name === 'Bluey and Bingo');
  assert.ok(bluey, 'Bluey and Bingo not in stored roster');
  assert.equal(bluey.since, '2027-05-25');
  assert.equal(bluey.limitedTime, undefined);
  assert.equal(bluey.category, 'classic');
});
