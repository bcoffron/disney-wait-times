// api/lib/roster.js
// ---------------------------------------------------------------------------
// OWNED ROSTER LAYER (Claude msg 230 ruling, Dec 2026).
//
// The dining and character catalogs are rebuilt from model output. A hand
// edit to a stored blob lasts only until the next rebuild, and a rebuild can
// also undo a curation decision (the Nov 2026 harvest dropped 9 operating
// venues outright, and Disney lists Bountiful Valley Brews as quick-service,
// which would seat a family's lunch at a cocktail kiosk). This file is the
// owned list the builds MERGE IN: the roster decides which venues and meets
// exist, where they are, and what class they carry; the model enriches
// (top picks, dietary items, meet times and tips) but never defines.
//
// Every build that produces dining or character data merges this roster:
//   - buildDiningDL        (api/cron-cache.js) -- roster venues join the
//                            stored dining list. (The dining shrink floor
//                            is NOT roster-derived: Claude msg 232
//                            decoupled it -- a fixed 25 in the builder,
//                            checked pre-merge. See cron-cache.js.)
//   - buildCatalogVenues   (api/cron-cache.js) -- roster pins win over
//                            harvest classification; absent roster venues
//                            are injected; hotel-intel entries never enter
//                            the park catalog.
//   - character_intel build (api/cron-cache.js) -- roster decides meets;
//                            suspended entries stay in the data, marked,
//                            and consumers exclude them.
//
// Consumers that place meets (scaffold pickCharacterMeet, the character
// contexts in generateschedule / reoptimize) read the status / limitedTime
// fields this layer stamps, so a limited-time meet stops being placed after
// its verify-by date until a human re-verifies it and bumps the date here.
//
// Editing rules: this file is the human review surface (the monthly
// location watch feeds it). Bump ROSTER_VERSION on any change. A
// limited-time entry's verifyBy is the announced end date when one exists,
// otherwise the next scheduled re-check date.
// ---------------------------------------------------------------------------

export const ROSTER_VERSION = 7;

// The exact guest-facing note a limited-time meet's card must carry
// (Claude msg 230: "A card note wherever one is placed").
export const LIMITED_TIME_CARD_NOTE = 'Limited time — confirm in the Disneyland app.';

// Name key: cron-cache's normalizeName normalization (lowercase, accents
// folded, punctuation stripped, spaces collapsed) plus a leading-"the"
// strip -- the model circulates both "Golden Horseshoe" and "The Golden
// Horseshoe", and a roster match must not miss on the article.
export function rosterNameKey(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/é/g, 'e').replace(/è/g, 'e').replace(/ê/g, 'e')
    .replace(/à/g, 'a').replace(/â/g, 'a').replace(/ô/g, 'o')
    .replace(/ù/g, 'u').replace(/û/g, 'u').replace(/î/g, 'i')
    .replace(/ï/g, 'i').replace(/ç/g, 'c')
    .replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
    .replace(/^the /, '');
}

// ---------------------------------------------------------------------------
// VENUES
//   scope: 'park'       -- a park dining venue; merged into the dining list
//                          and the park catalog.
//          'hotel-intel'-- recorded for hotel intel ONLY. Never a map pin,
//                          never a dining suggestion, never merged into a
//                          park build (Claude msg 230, Sequoia Perch).
//          'dtd-intel'  -- recorded for Downtown Disney intel ONLY (Claude
//                          msg 294, Jan 2027 watch). Same containment as
//                          hotel-intel: never merged into a park build.
//                          An entry for a venue that has not opened yet is
//                          never placed in a plan -- intel scope already
//                          guarantees that; its note records the announced
//                          timeframe exactly as announced (a year with
//                          "date TBA" means no month is guessed, ever).
//   aliases: former names a venue was renamed away from. A rename REPLACES
//            the name (the old statement does not sit beside the new one),
//            but the old name stays here so mentions of it still resolve
//            to this entry (rosterVenueLookup).
//   reservationOptions: the ordered booking channels for an intel venue
//            (first = the one to steer guests to), when they differ from
//            what the reservationPolicy value alone can say.
//   service: an explicit pin ('lounge', 'quickservice', ...) that WINS over
//            harvest classification, or null to let the catalog classifier
//            decide (the restored venues classify correctly by name).
//   reservationPolicy: 'walkup' | 'never_meal' | 'recommended' | 'required'
//            (the dining line RESV= value; 'never_meal' = may appear in the
//            data but must never seat a meal).
// ---------------------------------------------------------------------------
export const ROSTER_VENUES = [
  // -- Dec 2026 location watch (Claude msg 230) --
  { name: 'Bountiful Valley Brews', park: 'DCA', land: 'Performance Corridor',
    service: 'lounge', reservationPolicy: 'never_meal', walkupEase: 'lounge',
    scope: 'park', since: '2026-11-19', source: 'location-watch-2026-12',
    note: 'Outdoor cocktail bar (opened Nov 19, 2026). Disney lists it as quick-service and the name carries no "Lounge" backstop trigger, so the bar/lounge class is pinned here: the quick-service-only meal rule excludes it from meal seating. Only food item: pepperoni pizza egg rolls.' },
  { name: 'Sequoia Perch', park: null, land: "Disney's Grand Californian Hotel & Spa",
    service: 'lounge', reservationPolicy: 'never_meal', walkupEase: 'lounge',
    scope: 'hotel-intel', since: '2026-11-17', source: 'location-watch-2026-12',
    note: 'Club-level (concierge) lounge at the Grand Californian, opened Nov 17, 2026. Hotel intel only: guests cannot enter without club-level access, so it must never become a map pin or a dining suggestion.' },

  // -- Jan 2027 location watch (Claude msg 294): Downtown Disney intel.
  //    Recorded ONLY -- DTD is outside the park dining catalog, and none
  //    of these entries ever merge into a park build.
  { name: 'Gordon Ramsay at The Carnaby', park: null, land: 'Downtown Disney',
    service: 'table', reservationPolicy: 'recommended', walkupEase: null,
    reservationOptions: ['Disneyland app', 'OpenTable', 'restaurant website'],
    scope: 'dtd-intel', since: '2026-07-13', source: 'location-watch-2027-01',
    note: '1960s British gastropub (table-service), opened upstairs in Downtown Disney on July 13, 2026. Reservations: book in the Disneyland app first; OpenTable and the restaurant website also take them. This REPLACES the July 2026 record that booking was OpenTable-only and not available in the Disneyland app -- the app began taking Carnaby reservations in December 2026.' },
  { name: 'Bopo Go!', park: null, land: 'Downtown Disney',
    service: 'quickservice', walkupEase: null,
    scope: 'dtd-intel', source: 'location-watch-2027-01',
    note: 'Asian cafe / boba spot from the Bopomofo Cafe owners, in the former Jamba unit. Opening 2027, date TBA (Disney 2027 announcement, Dec 1, 2026): not yet open, so it is never placed in a plan, and no opening month is recorded or guessed.' },
  { name: 'Arthur & Sons Steakhouse', park: null, land: 'Downtown Disney',
    service: 'table', walkupEase: null,
    aliases: ['Arthur & Sons Steak and Bourbon'],
    scope: 'dtd-intel', source: 'location-watch-2027-01',
    note: 'Table-service steakhouse from Chef Joe Isidori, on the former Tortilla Jo\'s site. Renamed from Arthur & Sons Steak and Bourbon (Disney 2027 announcement, Dec 1, 2026); the old name is kept as an alias so mentions of it still resolve here. Opening 2027, date TBA: not yet open, so it is never placed in a plan, and no opening month is recorded or guessed.' },
  { name: 'Pearl\'s Roadside BBQ', park: null, land: 'Downtown Disney',
    service: 'quickservice', walkupEase: null,
    scope: 'dtd-intel', source: 'location-watch-2027-01',
    note: 'Quick-service BBQ from Chef Joe Isidori, on the former Tortilla Jo\'s site. Opening 2027, date TBA (Disney 2027 announcement, Dec 1, 2026): not yet open, so it is never placed in a plan, and no opening month is recorded or guessed.' },
  { name: 'Porto\'s Bakery & Cafe', park: null, land: 'Downtown Disney',
    service: null, walkupEase: null,
    scope: 'dtd-intel', source: 'location-watch-2027-01',
    note: 'On the former La Brea Bakery site. No opening timeframe announced; it was not on Disney\'s 2027 list (Dec 1, 2026 announcement); Anaheim approved its main building permit on Dec 2, 2026. Nothing further is recorded -- in particular, no opening year is inferred from its absence from the 2027 list.' },

  // -- Item-35 restore: operating venues the Nov 2, 2026 harvest dropped.
  //    park / land / reservationPolicy as last catalogued (Oct 2026 catalog).
  //    dataAsOf marks the snapshot their details come from: when a merge
  //    has to SUPPLY one of these (the harvest did not list it), the stored
  //    entry is stamped stale with this date (Claude msg 232) until a
  //    harvest or the location watch refreshes it.
  { name: 'Golden Horseshoe', park: 'DL', land: 'Frontierland',
    service: null, reservationPolicy: 'walkup', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Stage Door Cafe', park: 'DL', land: 'Frontierland',
    service: null, reservationPolicy: 'never_meal', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Tropical Hideaway', park: 'DL', land: 'Adventureland',
    service: null, reservationPolicy: 'never_meal', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Mint Julep Bar', park: 'DL', land: 'New Orleans Square',
    service: null, reservationPolicy: 'never_meal', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Fiddler, Fifer and Practical Cafe', park: 'DCA', land: 'Buena Vista Street',
    service: null, reservationPolicy: 'walkup', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Shawarma Palace', park: 'DCA', land: 'Avengers Campus',
    service: null, reservationPolicy: 'never_meal', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Ghirardelli Soda Fountain and Chocolate Shop', park: 'DCA', land: 'San Fransokyo Square',
    service: null, reservationPolicy: 'never_meal', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Paradise Garden Grill', park: 'DCA', land: 'Paradise Gardens Park',
    service: null, reservationPolicy: 'walkup', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },
  { name: 'Studio Catering Co.', park: 'DCA', land: 'Hollywood Land',
    service: null, reservationPolicy: 'walkup', walkupEase: null,
    scope: 'park', dataAsOf: '2026-10-28', source: 'item35-restore' },

  // -- Carryover: the pair the catalog builder used to hardcode as
  //    GUARANTEED injections, formalized here as roster entries.
  { name: 'Carthay Circle Lounge', park: 'DCA', land: 'Buena Vista Street',
    service: 'lounge', reservationPolicy: 'walkup', walkupEase: 'lounge',
    scope: 'park', source: 'guaranteed-carryover' },
  { name: 'Magic Key Terrace', park: 'DCA', land: 'Buena Vista Street',
    service: 'quickservice', reservationPolicy: 'walkup', walkupEase: 'easy',
    exclude: true, scope: 'park', source: 'guaranteed-carryover',
    note: 'Magic Key holders only: carried in the catalog with exclude=true so name resolution works but it is never suggested.' },
];

// ---------------------------------------------------------------------------
// CHARACTERS (meets)
//   status: 'active' | 'suspended'. A suspended meet stays in the stored
//           data, marked, and every consumer excludes it -- suspension is
//           not deletion (the Tomorrowland Fantastic Four entry may return).
//   limitedTime: { since, verifyBy } -- the scheduler places the meet only
//           on dates inside [since, verifyBy]; after verifyBy it stops
//           until the entry is re-verified and verifyBy is bumped here.
//   since: a top-level debut date for a meet that is NOT limited-time
//           (Bluey and Bingo, Jan 2027 watch): the meet is placeable only
//           on dates on/after since, with no upper bound and no
//           limited-time card note. Distinct from limitedTime on purpose:
//           a debut is not an ending.
//   category: one of the six onboarding tiles, or null when the character
//           belongs to no tile (Billie Doe: the Hexed lead fits none of
//           princess / classic / star_wars / pixar / marvel / villain).
// ---------------------------------------------------------------------------
export const ROSTER_CHARACTERS = [
  { name: 'Fantastic Four', category: 'marvel', park: 'DCA', location: 'Avengers Campus',
    status: 'active', source: 'location-watch-2026-12',
    limitedTime: { since: '2026-11-20', verifyBy: '2027-01-03' },
    notes: 'Meet the Fantastic Four (select appearances, with H.E.R.B.I.E.) at the mobile lab by Avengers Headquarters in Avengers Campus -- limited time.' },
  { name: 'Fantastic Four', category: 'marvel', park: 'DL', location: 'Tomorrowland',
    status: 'suspended', source: 'location-watch-2026-12',
    notes: 'Suspended Nov 20, 2026: the meet moved to Avengers Campus (DCA) for a limited run. Kept, not deleted -- reactivates if Disney returns it to Tomorrowland.' },
  { name: 'Bucky Barnes', category: 'marvel', park: 'DCA', location: 'Avengers Campus',
    status: 'active', source: 'location-watch-2026-12',
    limitedTime: { since: '2026-11-27', verifyBy: '2027-01-03' },
    notes: 'Meet Bucky Barnes at Heroic Encounters in Avengers Campus -- limited time.' },
  { name: 'Yelena Belova', category: 'marvel', park: 'DCA', location: 'Avengers Campus',
    status: 'active', source: 'location-watch-2026-12',
    limitedTime: { since: '2026-11-27', verifyBy: '2027-01-03' },
    notes: 'Meet Yelena Belova at Heroic Encounters in Avengers Campus -- limited time.' },
  { name: 'Doctor Doom', category: 'marvel', park: 'DCA', location: 'Avengers Campus',
    status: 'active', source: 'location-watch-2026-12',
    limitedTime: { since: '2026-12-11', verifyBy: '2027-01-03' },
    notes: 'Meet Doctor Doom at the Ancient Sanctum in Avengers Campus -- limited time.' },
  { name: 'Billie Doe', category: null, park: 'DL', location: 'Big Thunder Trail',
    status: 'active', source: 'location-watch-2026-12',
    limitedTime: { since: '2026-11-20', verifyBy: '2027-01-03' },
    notes: 'Meet Billie Doe from Hexed along Big Thunder Trail, between Frontierland and Fantasyland. She appears on select days only; confirm availability and times in the Disneyland app.' },
  // Category (Claude msg 294): the onboarding tile a guest who wants Bluey
  // would pick. The six tiles are Princesses / Mickey & Friends / Star
  // Wars / Pixar Pals / Marvel Heroes / Villains; Bluey is a Disney Junior
  // preschool meet, so the tile is Mickey & Friends ('classic') -- not
  // 'pixar' (Bluey is not a Pixar property).
  { name: 'Bluey and Bingo', category: 'classic', park: 'DCA', location: 'Stage 17, Hollywood Land',
    status: 'active', source: 'location-watch-2027-01', since: '2027-05-25',
    notes: 'Meet Bluey and Bingo inside Stage 17 in Hollywood Land -- their DCA debut, from May 25, 2027. (Bluey\'s Best Day Ever! continues at Fantasyland Theatre in Disneyland on select days.)' },
];

// ---------------------------------------------------------------------------
// Venue helpers
// ---------------------------------------------------------------------------

export function rosterParkVenues() {
  return ROSTER_VENUES.filter(v => v.scope === 'park');
}

// Resolve a venue mention to its roster entry, by current name OR by a
// recorded alias (a former name kept after a rename, so mentions of the
// old name still land on the renamed venue). Returns null when the
// roster does not speak for the name.
export function rosterVenueLookup(name) {
  const k = rosterNameKey(name);
  if (!k) return null;
  for (const v of ROSTER_VENUES) {
    if (rosterNameKey(v.name) === k) return v;
    if (Array.isArray(v.aliases) && v.aliases.some(a => rosterNameKey(a) === k)) return v;
  }
  return null;
}

// (Claude msg 232 removed the roster-derived dining shrink floor that
// lived here. Msg 230 anchored the floor to the roster's size; what
// shipped was a 12-entry overrides layer, against which a roster-count
// floor would gut the guard, and the roster+18 repair tied the guard to
// roster growth instead. The floor is now a FIXED 25 in cron-cache.js,
// applied to the harvest's own count before the roster merge, and the
// completeness guard is set-based carry-forward in the builders. This
// module deliberately exports no floor.)

// The stale marker (Claude msg 232): data carried from an older snapshot,
// stamped with the date that data was current. The roster merges stamp it
// on entries they supply from a dated snapshot (the item-35 nine), and
// the builders' carry-forward stamps the SAME shape on venues carried
// from the last good catalog, so consumers treat every not-current venue
// uniformly: { asOf: 'YYYY-MM-DD', reason: 'roster-restore' |
// 'carry-forward' }.
export function staleVenueMarker(asOf, reason) {
  return { asOf: asOf, reason: reason };
}

function rosterVenueId(name) {
  return rosterNameKey(name).replace(/ /g, '_').replace(/[^a-z0-9_]/g, '');
}

// Merge the roster into a dining harvest (buildDiningDL's venue objects:
// {name, park, land, resv, topPick, kids, veg, vegan, gf}). A roster venue
// the harvest already lists keeps the model's enrichment (topPick, kids,
// dietary) but takes the roster's park / land / resv -- the roster decides
// what and where; the model enriches. A roster venue the harvest dropped is
// appended. Hotel-intel entries are never merged. Returns a new array.
export function mergeRosterIntoDiningVenues(harvested) {
  const out = (Array.isArray(harvested) ? harvested : []).slice();
  const byKey = new Map();
  out.forEach((v, i) => { if (v && v.name) byKey.set(rosterNameKey(v.name), i); });
  for (const r of rosterParkVenues()) {
    const k = rosterNameKey(r.name);
    if (byKey.has(k)) {
      const i = byKey.get(k);
      out[i] = Object.assign({}, out[i], { park: r.park, land: r.land, resv: r.reservationPolicy });
    } else {
      const entry = { name: r.name, park: r.park, land: r.land, resv: r.reservationPolicy, topPick: '', kids: '' };
      if (r.name === 'Bountiful Valley Brews') entry.topPick = 'Pepperoni pizza egg rolls';
      // A roster entry carrying a data snapshot date (the item-35 nine)
      // enters with October data: stamp it stale until a harvest or the
      // watch refreshes it. A harvest-listed match above takes no stamp --
      // the harvest refreshed it.
      if (r.dataAsOf) entry.stale = staleVenueMarker(r.dataAsOf, 'roster-restore');
      out.push(entry);
      byKey.set(k, out.length - 1);
    }
  }
  return out;
}

// Merge the roster into parsed catalog venues (buildCatalogVenues' output
// shape: {id, name, park, land, service, reservationPolicy, walkupEase,
// exclude?}). Roster pins win: park / land always; service / walkupEase
// when the roster pins them; exclude when the roster sets it. A roster
// venue absent from the harvest is injected, classified by the caller's
// classifier unless the roster pins its service. Hotel-intel entries are
// never injected. Returns { venues, applied, injected } for build logging.
export function mergeRosterIntoCatalogVenues(venues, classify) {
  const out = (Array.isArray(venues) ? venues : []).slice();
  const byKey = new Map();
  out.forEach((v, i) => { if (v && v.name) byKey.set(rosterNameKey(v.name), i); });
  const applied = [], injected = [];
  for (const r of rosterParkVenues()) {
    const k = rosterNameKey(r.name);
    if (byKey.has(k)) {
      const i = byKey.get(k);
      const v = Object.assign({}, out[i]);
      v.park = r.park;
      v.land = r.land;
      if (r.service) v.service = r.service;
      if (r.reservationPolicy) v.reservationPolicy = r.reservationPolicy;
      if (r.walkupEase) v.walkupEase = r.walkupEase;
      if (r.exclude) v.exclude = true;
      v.rosterPinned = true;
      out[i] = v;
      applied.push(r.name);
    } else {
      const cls = (typeof classify === 'function') ? classify(r.name) : { service: 'quickservice', walkupEase: 'easy' };
      const v = {
        id: rosterVenueId(r.name),
        name: r.name,
        park: r.park,
        land: r.land,
        service: r.service || cls.service,
        reservationPolicy: r.reservationPolicy,
        walkupEase: r.walkupEase || cls.walkupEase,
        rosterPinned: true,
      };
      if (r.exclude) v.exclude = true;
      if (r.dataAsOf) v.stale = staleVenueMarker(r.dataAsOf, 'roster-restore');
      out.push(v);
      byKey.set(k, out.length - 1);
      injected.push(r.name);
    }
  }
  return { venues: out, applied, injected };
}

// ---------------------------------------------------------------------------
// Character helpers
// ---------------------------------------------------------------------------

// Is this meet placeable on the given trip date ('YYYY-MM-DD')? Suspended
// meets never are. A limited-time meet is placeable only inside
// [since, verifyBy] -- after verifyBy it stops until re-verified. A meet
// with a top-level debut `since` (not limited-time) is placeable only
// on/after that date, with no upper bound. With no date given, an active
// meet is placeable (date-less callers keep their legacy behavior;
// suspension still applies).
export function characterPlaceableOn(c, dateStr) {
  if (!c || c.status === 'suspended') return false;
  if (dateStr && c.since && dateStr < c.since) return false;
  const lt = c.limitedTime;
  if (lt && dateStr) {
    if (lt.since && dateStr < lt.since) return false;
    if (lt.verifyBy && dateStr > lt.verifyBy) return false;
  }
  return true;
}

// Does this meet's window cover at least one of the given trip dates?
export function characterCoversAnyDate(c, dateStrs) {
  if (!c || c.status === 'suspended') return false;
  if (!c.limitedTime && !c.since) return true;
  if (!Array.isArray(dateStrs) || !dateStrs.length) return true;
  return dateStrs.some(d => characterPlaceableOn(c, d));
}

// Merge the roster into a model-built character list (character_intel
// build). The roster decides which meets exist and where:
//   - a model entry matching a roster entry (same name; park match decides
//     which) takes the roster's park / location / status / limitedTime and
//     keeps the model's enrichment (notes, windows, wait) unless the roster
//     carries its own notes;
//   - a model entry whose name matches a roster meet but whose park matches
//     no active entry is the stale-location form of a moved meet: it takes
//     the suspended entry's shape;
//   - roster entries with no model counterpart are added (active entries
//     with their roster notes; suspended entries too, so the suspension is
//     recorded in the stored data, marked, for consumers to exclude);
//   - model entries the roster does not cover pass through untouched (the
//     roster is deliberately minimal; it governs where it speaks).
// Every roster-touched entry is stamped rosterPinned: true. Returns a new
// array.
export function mergeRosterIntoCharacters(modelCharacters) {
  const model = Array.isArray(modelCharacters) ? modelCharacters : [];
  const byName = new Map();
  for (const r of ROSTER_CHARACTERS) {
    const k = rosterNameKey(r.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }
  const parkKey = (p) => String(p || '').trim().toUpperCase();
  const out = [];
  const covered = new Set(); // roster entries (by name+park) already represented
  for (const c of model) {
    if (!c || !c.name) { out.push(c); continue; }
    const candidates = byName.get(rosterNameKey(c.name));
    if (!candidates || !candidates.length) { out.push(c); continue; }
    let match = candidates.find(r => parkKey(r.park) === parkKey(c.park));
    if (!match) {
      // Stale-location form of a moved meet: prefer the suspended entry;
      // otherwise the (single) active entry's location wins.
      match = candidates.find(r => r.status === 'suspended') || candidates.find(r => r.status === 'active') || candidates[0];
    }
    covered.add(rosterNameKey(match.name) + '|' + parkKey(match.park));
    const merged = Object.assign({}, c, {
      park: match.park,
      location: match.location,
      status: match.status,
      rosterPinned: true,
    });
    if (match.category != null) merged.category = match.category;
    if (match.limitedTime) merged.limitedTime = match.limitedTime;
    else delete merged.limitedTime;
    if (match.since) merged.since = match.since;
    else delete merged.since;
    if (match.status === 'suspended' || !merged.notes) merged.notes = match.notes || merged.notes || '';
    out.push(merged);
  }
  for (const r of ROSTER_CHARACTERS) {
    const key = rosterNameKey(r.name) + '|' + parkKey(r.park);
    if (covered.has(key)) continue;
    const entry = {
      name: r.name,
      category: r.category,
      park: r.park,
      location: r.location,
      notes: r.notes || '',
      status: r.status,
      rosterPinned: true,
    };
    if (r.limitedTime) entry.limitedTime = r.limitedTime;
    if (r.since) entry.since = r.since;
    out.push(entry);
  }
  return out;
}
