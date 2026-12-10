// redeploy-touch 2026-06-14: force Vercel to rebuild this function with current CORS headers (was serving stale deploy without Access-Control-Allow-Origin)
import { list } from '@vercel/blob';
import { registryReadKeys, tripReadKeys } from './lib/salt-paths.js';
// Shared anchor verify (anchor fix lane, Nov 4, 2026 -- Claude msg 205
// section 2): verifyAnchorDay is the ONE anchor check for all three call
// sites (post-generation, this endpoint's post-check, the /api/trip save
// seam). scaffold.js is import-free, so this adds no cycle.
import { verifyAnchorDay, buildCatalogIndex, parseCatalogVenues, correctVenueServices, closedNamesFromProse, parseReservationEntry } from './scaffold.js';
import { LIMITED_TIME_CARD_NOTE } from './lib/roster.js';

// --- Registry-backed trip-code validation (Oct 2026 lockdown) ---
// A trip code is valid only if it was actually issued (present in the trip
// registry) — the old shape-only check accepted any string of N+ chars.
// Same salted registry read as api/trip.js, 60s cache.
let _authRegCache = null, _authRegCacheAt = 0;
async function _readAuthRegistry() {
  try {
    if (!_authRegCache || Date.now() - _authRegCacheAt > 60000) {
      const _keys = registryReadKeys();
      for (const _k of _keys) {
        const { blobs } = await list({ prefix: _k });
        if (blobs && blobs.length) {
          const _r = await fetch(blobs[0].url);
          if (_r.ok) { _authRegCache = await _r.json(); _authRegCacheAt = Date.now(); break; }
        }
      }
    }
  } catch (e) { /* fall through to whatever cache we have (fail closed if none) */ }
  return _authRegCache;
}

async function _isRegisteredTripCode(code) {
  if (!code || typeof code !== 'string') return false;
  const _reg = await _readAuthRegistry();
  return !!(_reg && _reg[code]);
}

// --- Validated trip session (restoration step ii, Oct 8, 2026) -------------
// Role is resolved SERVER-SIDE from the registry entry: the registry is the
// source of role, and the presented code is only the lookup key. The code
// string's suffix is NEVER parsed for role, and a client-sent role is never
// trusted. The session every endpoint enforces on is:
// { code, tripId, role, status, expires, expired } -- null = no session.
async function _resolveTripSession(code) {
  if (!code || typeof code !== 'string') return null;
  const _reg = await _readAuthRegistry();
  const _entry = _reg && _reg[code];
  if (!_entry) return null;
  let _expired = false;
  if (_entry.expires) {
    const _exp = new Date(_entry.expires + 'T23:59:59Z');
    if (!isNaN(_exp) && _exp < new Date()) _expired = true;
  }
  return { code: code, tripId: _entry.tripId, role: _entry.role || '', status: _entry.status || '', expires: _entry.expires || null, expired: _expired };
}

// Leader session: the registry's admin role on an active, unexpired entry --
// the same test api/trip.js applies to trip saves.
function _isLeaderSession(s) {
  return !!s && s.role === 'admin' && s.status === 'active' && !s.expired;
}


// --------- Per-IP daily AI cap (50 requests per IP per 24 hours) -----------
const aiDailyLimit = new Map();

function checkAILimit(ip) {
    const now = Date.now();
    const windowMs = 24 * 60 * 60 * 1000;
    const max = 50;
    if (!aiDailyLimit.has(ip)) {
          aiDailyLimit.set(ip, { count: 1, resetAt: now + windowMs });
          return true;
    }
    const record = aiDailyLimit.get(ip);
    if (now > record.resetAt) {
          aiDailyLimit.set(ip, { count: 1, resetAt: now + windowMs });
          return true;
    }
    if (record.count >= max) return false;
    record.count++;
    return true;
}

// --------- Hardcoded model allowlist --- never trust client-supplied model ---
const MODEL = 'claude-haiku-4-5-20251001';

// Bounded blob JSON fetch - stops a slow Vercel Blob read from hanging past maxDuration (which yields a platform HTML error page)
async function fetchJsonTimeout(url, ms) {
  const _c = new AbortController();
  const _t = setTimeout(() => _c.abort(), ms || 8000);
  try {
    const r = await fetch(url, { signal: _c.signal });
    return await r.json();
  } finally {
    clearTimeout(_t);
  }
}

// --------- buildCacheContext ------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Reads from new two-cache architecture and extracts only requested sections.
async function buildCacheContext(sectionNames, includeDynamic = false) {
    const results = {};
    const dynamicSections = ['CURRENT_CLOSURES', 'TRIP_CONTEXT', 'CURRENT_LL_PRICING', 'SPECIAL_EVENTS'];

  // Stable cache
  try {
        const { blobs: sb } = await list({ prefix: 'twize/park_intel_dl_stable.json' });
        if (sb && sb.length) {
                const fetchUrl = sb[0].downloadUrl || sb[0].url;
                const stableData = await fetchJsonTimeout(fetchUrl);
                const sections = stableData.data.sections || {};
                sectionNames.forEach(name => {
                          if (sections[name]) {
                                      results[name] = typeof sections[name] === 'string'
                                        ? sections[name]
                                                    : JSON.stringify(sections[name]);
                          }
                });
        }
  } catch (e) {
        console.error('[cache] stable read error:', e.message);
  }

  // Dynamic cache
  if (includeDynamic) {
        try {
                const { blobs: db } = await list({ prefix: 'twize/park_intel_dl_dynamic.json' });
                if (db && db.length) {
                          const fetchUrl = db[0].downloadUrl || db[0].url;
                          const dynamicData = await fetchJsonTimeout(fetchUrl);
                          const sections = dynamicData.data.sections || {};
                          dynamicSections.forEach(name => {
                                      if (sections[name]) {
                                                    results[name] = typeof sections[name] === 'string'
                                                      ? sections[name]
                                                                    : JSON.stringify(sections[name]);
                                      }
                          });
                }
        } catch (e) {
                console.error('[cache] dynamic read error:', e.message);
        }
  }

  const expectedSections = sectionNames.concat(includeDynamic ? dynamicSections : []);
  const missingSections = expectedSections.filter(name => !results[name]);
  if (missingSections.length) {
    console.error('[cache] MISSING SECTIONS:', missingSections.join(','), '| present:', Object.keys(results).join(','));
  }
  return results;
}

// --------- Character intel (unchanged) ---------------------------------------------------------------------------------------------------------------------------------------
async function getCharacterIntel() {
    try {
          const { blobs } = await list({ prefix: 'twize/character_intel.json' });
          if (!blobs || blobs.length === 0) return null;
          const fetchUrl = blobs[0].downloadUrl || blobs[0].url;
          const parsed = await fetchJsonTimeout(fetchUrl);
          if (!parsed || !parsed.data) return null;
          const dataObj = typeof parsed.data === 'string' ? JSON.parse(parsed.data) : parsed.data;
          const disclaimer = dataObj.disclaimer || 'Character schedules are planned in advance but can change without notice. Check with a cast member on the day.';
          const characters = Array.isArray(dataObj.characters) ? dataObj.characters : [];
          return { disclaimer, characters };
    } catch (e) {
          console.error('Character intel fetch error:', e.message);
          return null;
    }
}

function buildCharacterContext(charIntel, maxChars) {
    if (!charIntel) return null;
    const { disclaimer, characters } = charIntel;
    if (!characters.length) return null;
    const lines = [];
    for (const c of characters) {
          // Owned roster (api/lib/roster.js, Claude msg 230): a suspended
          // meet does not exist for consumers -- never present it, even as
          // a conflict window. Limited-time meets carry their card note.
          if (!c || c.status === 'suspended') continue;
          const windows = Array.isArray(c.typicalWindows) ? c.typicalWindows.join(', ') : (c.typicalWindows || '');
          lines.push('- ' + c.name + ' | ' + (c.location || '') + ' | Windows: ' + windows + ' | Typical wait: ' + (c.typicalWait || 0) + ' min' + (c.limitedTime ? ' | ' + LIMITED_TIME_CARD_NOTE : ''));
    }
    const body = lines.join('\n');
    const full = 'CHARACTER INTEL (from cache --- do not fabricate):\nDisclaimer: ' + disclaimer + '\n\nCharacter windows to avoid conflicts:\n' + body;
    return full.substring(0, maxChars);
}

// --------- Normalize entry ---------------------------------------------------------------------------------------------------------------------------------------
// KEEP-ALL-FIELDS (anchor fix lane part 8, Nov 4, 2026 -- Claude
// anchor-lane ruling, hardening point 1): normalization starts from a
// COPY of the model's entry and then normalizes the known fields, so a
// field this function does not know about survives by default. Until
// now the entry was rebuilt from a fixed field list: every field the
// list did not name dropped silently, which is how the anchor stamps
// were lost on every reoptimize round-trip before part 4 -- and the
// part 4/7 passthrough list only fixed the fields it named, one line
// per stamp, so the next new field would have dropped the same way.
// The known-field behavior below is exactly what the rebuild version
// did (the suites are the spec):
//   - t/h/type/n/land are derived from their aliases; the consumed
//     alias keys (time, name, title, attraction, note, tip,
//     description) and the alternate name carriers (ride, venue -- h
//     is canonical after normalization, and the anchor verify matches
//     on it) do not ride through;
//   - ll / returnStart / returnEnd never ride through model output:
//     booking state is re-derived by the deterministic layers, never
//     echoed (pinned by the part 4 stamps suite);
//   - the dining-only fields (topPick, veg, kids, reservationTime)
//     exist only on dining/quickservice entries, with the same
//     truthiness and boolean-deletion rules as before, and the
//     character fields (typicalWait, vipAccessible, disclaimer) only
//     on character entries.
// The anchor stamps are no longer this function's concern at all: the
// handler restores them deterministically from the matching INPUT item
// after normalization (see the stamp restore where normalizeEntry is
// applied), so what the model echoes for them is irrelevant either way.
function normalizeEntry(e) {
    var base = Object.assign({}, e);
    base.t = e.t || e.time || '';
    base.h = e.h || e.name || e.title || e.attraction || '';
    base.type = e.type || 'ride';
    base.n = e.n || e.note || e.tip || e.description || '';
    base.land = e.land || '';
    delete base.time; delete base.name; delete base.title; delete base.attraction;
    delete base.note; delete base.tip; delete base.description;
    delete base.ride; delete base.venue;
    delete base.ll; delete base.returnStart; delete base.returnEnd;
    if (e.type === 'dining' || e.type === 'quickservice') {
          if (e.topPick) base.topPick = e.topPick; else delete base.topPick;
          if (e.veg) base.veg = e.veg; else delete base.veg;
          if (e.kids) base.kids = e.kids; else delete base.kids;
          if (e.reservationTime) base.reservationTime = e.reservationTime; else delete base.reservationTime;
          if (base.topPick === true || base.topPick === false || base.topPick === 'true' || base.topPick === 'false') { delete base.topPick; }
          if (base.veg === true || base.veg === false || base.veg === 'true' || base.veg === 'false') { delete base.veg; }
          if (base.kids === true || base.kids === false || base.kids === 'true' || base.kids === 'false') { delete base.kids; }
    } else {
          delete base.topPick; delete base.veg; delete base.kids; delete base.reservationTime;
    }
    if (e.type === 'character') {
          base.typicalWait = e.typicalWait || 0;
          base.vipAccessible = !!e.vipAccessible;
          base.disclaimer = true;
    } else {
          delete base.typicalWait; delete base.vipAccessible; delete base.disclaimer;
    }
    if (e.type === 'tip' || e.type === 'snack' || e.type === 'photo' || e.type === 'character') {
          const origNote = e.n || e.note || e.tip || e.description || '';
          if (base.n && origNote && base.n.length < origNote.length) {
                  base.n = origNote;
          }
    }
    return base;
}

// --------- Remainder-scope guard helpers (Claude ruling, Oct 22, 2026) ----
// DETERMINISTIC, server-side enforcement of the settled remainder rule:
// a mid-trip re-optimization may only move items that start at or after
// (park-local now - 30 min). The client flows scope their payloads the
// same way, but the endpoint is authoritative -- the build-48 defect was
// a client whose in-trip test silently never fired (a stored non-ISO
// date parsed to Invalid Date), so it sent the whole day and past items
// were re-timed and written. A client-side fix alone leaves the
// invariant one new call site away from breaking again.
// The cutoff clock is PARK-LOCAL, computed here -- never the client's
// phone clock and never a client-sent time (this endpoint has received
// tripDayDate: 'Invalid Date' from the affected client). Park identity
// comes from the trip record (registry-issued, not client-editable).
// No park->timezone mapping existed in this codebase before this guard
// (every prior use hardcodes America/Los_Angeles for Disneyland), so a
// small static map lives here; it must only ever be extended with
// first-party park knowledge, never inferred from request data.
const _SCOPE_GRACE_MIN = 30;
const _SCOPE_PARK_TZ = [
      { re: /disneyland|california adventure/i, tz: 'America/Los_Angeles' },
      { re: /magic kingdom|epcot|hollywood studios|animal kingdom|walt disney world/i, tz: 'America/New_York' }
];
function _scopeParkTimezone(parkOrLocation) {
      const s = String(parkOrLocation || '');
      for (const row of _SCOPE_PARK_TZ) { if (row.re.test(s)) return row.tz; }
      return null;
}
const _SCOPE_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// Tolerant day parse for stored/requested day strings: ISO (2026-10-22),
// the onboarding long form (Oct 22, 2026), and the year-less client label
// (Thu Oct 22). Returns { y|null, m, d } or null.
function _scopeParseDay(str) {
      if (!str || typeof str !== 'string') return null;
      const s = str.trim();
      let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return { y: +m[1], m: +m[2], d: +m[3] };
      const re = /([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/g;
      let mm;
      while ((mm = re.exec(s)) !== null) {
            const mon = _SCOPE_MONTHS[mm[1].substring(0, 3).toLowerCase()];
            if (mon) return { y: mm[3] ? +mm[3] : null, m: mon, d: +mm[2] };
      }
      return null;
}
// Resolve which trip day a request targets by matching the requested
// date fields against the trip record's own day list. Returns
// { ymd, park } or null when nothing matches unambiguously.
function _scopeResolveDay(tripCfg, tripDayDate, dayLabel) {
      const days = (tripCfg && Array.isArray(tripCfg.days)) ? tripCfg.days : [];
      if (!days.length) return null;
      const want = _scopeParseDay(tripDayDate) || _scopeParseDay(dayLabel);
      if (!want) return null;
      for (const dy of days) {
            const pd = _scopeParseDay(dy && dy.date);
            if (!pd) continue;
            if (pd.m === want.m && pd.d === want.d && (want.y === null || pd.y === null || pd.y === want.y)) {
                  return { ymd: pd.y + '-' + String(pd.m).padStart(2, '0') + '-' + String(pd.d).padStart(2, '0'), park: (dy && dy.park) || '' };
            }
      }
      return null;
}
// Park-local { ymd, minutes } for an instant, Intl formatToParts in the
// park's zone (the monitor's pacificParts approach, generalized).
function _scopeParkNow(instantMs, tz) {
      const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      });
      const parts = {};
      for (const p of fmt.formatToParts(new Date(instantMs))) { parts[p.type] = p.value; }
      let hh = parseInt(parts.hour, 10);
      if (hh === 24) hh = 0;
      return { ymd: parts.year + '-' + parts.month + '-' + parts.day, minutes: hh * 60 + parseInt(parts.minute, 10) };
}
function _scopeFmtMin(min) {
      if (min === null || min === undefined || isNaN(min)) return '';
      let h = Math.floor(min / 60);
      const mn = min % 60;
      const ap = h >= 12 ? 'PM' : 'AM';
      h = h % 12; if (h === 0) h = 12;
      return h + ':' + String(mn).padStart(2, '0') + ' ' + ap;
}
// Anchor-verify day resolution: the INDEX of the trip day a request
// targets, matched the same way _scopeResolveDay matches (same tolerant
// parse, same first-match rule) -- verifyAnchorDay judges records per
// day index, so the anchor check needs the index, not just the date.
// _scopeResolveDay's own return shape is deep-equal tested by
// test/reoptimize-scope.test.mjs and deliberately not extended.
function _anchorDayIndex(tripCfg, tripDayDate, dayLabel) {
      const days = (tripCfg && Array.isArray(tripCfg.days)) ? tripCfg.days : [];
      if (!days.length) return -1;
      const want = _scopeParseDay(tripDayDate) || _scopeParseDay(dayLabel);
      if (!want) return -1;
      for (let i = 0; i < days.length; i++) {
            const pd = _scopeParseDay(days[i] && days[i].date);
            if (!pd) continue;
            if (pd.m === want.m && pd.d === want.d && (want.y === null || pd.y === null || pd.y === want.y)) return i;
      }
      return -1;
}
// The trip record for the scope guard (same salted
// key discipline as the registry read above).
async function _readTripConfigForScope(tripId) {
      if (!tripId) return null;
      const _keys = tripReadKeys(tripId);
      for (const _k of _keys) {
            try {
                  const { blobs } = await list({ prefix: _k });
                  if (blobs && blobs.length) {
                        const _d = await fetchJsonTimeout(blobs[0].downloadUrl || blobs[0].url);
                        if (_d) return _d.tripConfig || (_d.tripData && _d.tripData.tripConfig) || null;
                  }
            } catch (e) { /* try the next key */ }
      }
      return null;
}

// --------- Main handler ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key, x-trip-code');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const MAX_REQUEST_SIZE = 500 * 1024; // 500KB
      const contentLength = parseInt(req.headers['content-length'] || '0');
      if (contentLength > MAX_REQUEST_SIZE) {
              return res.status(413).json({ error: 'Request too large' });
      }
    
  // -- C: Per-IP daily AI cap -------------------------------------------------------
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || 'unknown';
    if (!checkAILimit(ip)) {
                console.warn('[SECURITY] Rate limit exceeded:', { endpoint: req.url, ip: req.headers['x-forwarded-for']?.split(',')[0] || 'unknown', time: new Date().toISOString() });
        return res.status(429).json({ error: 'Too many requests' });
    }

  // -- Security logging -------------------------------------------------------------
  console.log('[AI] Request:', {
        endpoint: req.url,
        ip,
        time: new Date().toISOString()
  });

  // -- AUTH CHECK -----------------------------------------------------------
  const _adminKey = (process.env.ADMIN_KEY || '').toLowerCase();
    const _sentAdmin = (req.headers['x-admin-key'] || req.body && req.body.adminKey || '').toLowerCase();
    const _tripCode = (req.body && req.body.tripCode) || req.headers['x-trip-code'] || '';
    const _isAdmin = _adminKey.length > 0 && _sentAdmin === _adminKey;
    const _session = _isAdmin ? null : await _resolveTripSession(_tripCode);
    const _isValidTrip = _isAdmin || !!_session;
    if (!_isAdmin && !_isValidTrip) {
                console.warn('[SECURITY] Auth failed:', { endpoint: req.url, ip: req.headers['x-forwarded-for']?.split(',')[0] || 'unknown', reason: 'invalid_token', time: new Date().toISOString() });
        return res.status(401).json({ error: 'Authentication required.' });
    }
    // -- ROLE GATE (restoration step ii, Oct 8, 2026) -----------------------
    // AI re-optimization is a trip-LEADER action. A validated guest
    // session (the pair's view-only code) is rejected here, server-side --
    // the hidden button was never the enforcement. Role comes from the
    // registry via the validated session above; the admin-key bypass is
    // unchanged.
    if (!_isAdmin && !_isLeaderSession(_session)) {
                console.warn('[SECURITY] Role denied:', { endpoint: req.url, ip: req.headers['x-forwarded-for']?.split(',')[0] || 'unknown', reason: 'guest_role', time: new Date().toISOString() });
        return res.status(403).json({ error: 'View-only trip code: only the trip leader can re-optimize the plan.', role: (_session && _session.role) || 'guest' });
    }
    // -------------------------------------------------------------------------

  // -- D: 30-second timeout on Anthropic API calls ----------------------------------
  const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
          const { scheduleItems, dayLabel, tripDayDate, isInTrip, currentTime, liveWaits, apiKey: clientKey, ridePrefsContext, heldReturns } = req.body;
          const apiKey = process.env.ANTHROPIC_API_KEY || clientKey;
          if (!apiKey) return res.status(500).json({ error: 'No API key' });


      // ------ Held Lightning Lane returns (LL plan-side package, Oct 8, 2026) ------
      // Booked returns the leader confirmed in the app (tripConfig.
      // heldReturns for this day, sent by the client). Anchors in the
      // same class as confirmed reservations: the prompt names them
      // below, and the deterministic post-check refuses to emit a plan
      // that drops one or moves its ride away from the booked window --
      // such a plan is replaced by the unchanged input plus a named
      // conflict (Claude msg 66, ruling B). Times parse with the same
      // tolerance as the rest of this file; an unparseable held record
      // is ignored rather than guessed at.
      const _parseClock = (t) => { if (!t) return null; const m = String(t).match(/(\d+):(\d+)\s*(AM|PM)/i); if (!m) return null; let h = parseInt(m[1], 10); const mn = parseInt(m[2], 10) || 0; const pm = m[3].toUpperCase() === 'PM'; if (pm && h !== 12) h += 12; if (!pm && h === 12) h = 0; return h * 60 + mn; };
      const _held = (Array.isArray(heldReturns) ? heldReturns : []).map(r => {
            if (!r || typeof r !== 'object') return null;
            const ride = String(r.ride || '').trim();
            const startMin = _parseClock(r.returnStart), endMin = _parseClock(r.returnEnd);
            if (!ride || startMin === null || endMin === null) return null;
            return { ride, returnStart: r.returnStart, returnEnd: r.returnEnd, startMin, endMin };
      }).filter(Boolean);
      // Input-side anchor collisions: a held window that swallows a
      // confirmed dining / reservation anchor's start -- or starts
      // while that meal is underway (an hour from its time) -- is
      // surfaced on the response, never silently resolved by moving
      // either anchor.
      const _heldConflicts = [];
      if (_held.length && Array.isArray(scheduleItems)) {
            for (const hr of _held) {
                  for (const it of scheduleItems) {
                        if (!it) continue;
                        const isAnchor = it.isConfirmed === true || it.reservation === true || it.anchor === true;
                        if (!isAnchor) continue;
                        const dm = _parseClock(it.t);
                        if (dm === null) continue;
                        if ((dm >= hr.startMin && dm < hr.endMin) || (hr.startMin >= dm && hr.startMin < dm + 60)) {
                              _heldConflicts.push({ ride: hr.ride, type: 'anchor-overlap', detail: 'Your booked ' + hr.ride + ' return (' + hr.returnStart + ' \u2013 ' + hr.returnEnd + ') overlaps ' + (it.h || 'a confirmed reservation') + ' at ' + (it.t || '') + ' \u2014 both are locked in, so nothing was moved.' });
                              break;
                        }
                  }
            }
      }
      // ------ Remainder-scope context (Claude ruling, Oct 22, 2026) ------
      // Resolved from the TRIP RECORD (registry session -> trip blob),
      // never from client-sent fields alone: the client whose scoping
      // failed is the client whose date fields cannot be trusted. The
      // guard arms only when the resolved day IS today at the park --
      // pre-trip days keep whole-day planning. Any failure to resolve
      // (no session, no trip record, unknown park, unresolvable day)
      // leaves _scopeCtx null and the guard silent: it must never
      // block a legitimate plan on a guess.
      let _scopeCtx = null;
      let _tripCfg = null;
      try {
            _tripCfg = _session ? await _readTripConfigForScope(_session.tripId) : null;
            if (_tripCfg) {
                  const _day = _scopeResolveDay(_tripCfg, tripDayDate, dayLabel);
                  const _tz = _day ? _scopeParkTimezone(_day.park || _tripCfg.location || '') : null;
                  if (_day && _tz) {
                        const _pnow = _scopeParkNow(Date.now(), _tz);
                        if (_pnow.ymd === _day.ymd) _scopeCtx = { cutoffMin: _pnow.minutes - _SCOPE_GRACE_MIN, tz: _tz, dayYmd: _day.ymd };
                  }
            }
      } catch (e) { console.log('[reoptimize] scope context unresolved:', e.message); }
      if (_scopeCtx) console.log('[reoptimize] scope guard armed: day ' + _scopeCtx.dayYmd + ' (' + _scopeCtx.tz + '), cutoff ' + _scopeFmtMin(_scopeCtx.cutoffMin));
      // ------ Anchor-verify context (anchor fix lane part 2, Nov 4, 2026) --
      // The post-check below runs the shared verifyAnchorDay against the
      // anchor RECORDS for the day being optimized. The records of truth
      // are the STORED trip config's (reservations, held returns, the
      // day's VIP window) -- read from the same registry-resolved trip
      // record the scope guard uses, never assembled from client-sent
      // fields: the request being checked does not get to declare which
      // bookings exist. The day index is resolved with the scope guard's
      // own date matching. When no stored record resolves (admin-key
      // calls carry no session; a legacy trip record may be unreadable),
      // the check falls back to the held returns the client sent for
      // this day -- the one record class the request itself carries --
      // so the shared verify still judges held returns on every path.
      let _anchorCtx = null;
      try {
            if (_tripCfg) {
                  const _aIdx = _anchorDayIndex(_tripCfg, tripDayDate, dayLabel);
                  if (_aIdx >= 0) {
                        const _aDayCfg = (Array.isArray(_tripCfg.days) && _tripCfg.days[_aIdx]) || {};
                        // Null-day partition (anchor fix lane part 6,
                        // Nov 4, 2026 -- Claude flag 5): a stored
                        // reservation record with a readable time but
                        // NO day (legacy flat shapes only -- the
                        // shipped Dining slide always writes a day;
                        // pretrip trace Q4) belongs to no day, so at
                        // this RECORD-keyed call site it is filtered
                        // out of the config the verify judges and
                        // surfaced by name on the response as needing
                        // a day (anchorRecordsNeedingDay). It creates
                        // no expectation and can never cause a refusal
                        // here. The generation call site is NOT
                        // partitioned: its per-day context strings
                        // carry day:null by design.
                        let _aCfg = _tripCfg;
                        const _aNeedsDay = [];
                        const _ndKeptF = [], _ndKeptD = [], _ndSeen = new Set();
                        const _ndSplit = (arr, out) => {
                              for (const _rec of (Array.isArray(arr) ? arr : [])) {
                                    const _pr = parseReservationEntry(_rec);
                                    if (_pr && _pr.timeMin !== null && _pr.day === null) {
                                          const _ndKey = _pr.name + '|' + _pr.timeMin;
                                          if (!_ndSeen.has(_ndKey)) {
                                                _ndSeen.add(_ndKey);
                                                _aNeedsDay.push({ name: _pr.name, time: _pr.time, detail: 'the ' + _pr.name + ' reservation at ' + _pr.time + ' has no day recorded, so it is not anchored to any day -- give it a day through the trip editor so it can be protected' });
                                          }
                                          continue;
                                    }
                                    out.push(_rec);
                              }
                        };
                        _ndSplit(_tripCfg.reservations, _ndKeptF);
                        _ndSplit(_tripCfg.dining && _tripCfg.dining.reservations, _ndKeptD);
                        if (_aNeedsDay.length) {
                              _aCfg = Object.assign({}, _tripCfg, { reservations: _ndKeptF, dining: Object.assign({}, _tripCfg.dining || {}, { reservations: _ndKeptD }) });
                              console.log('[reoptimize] reservation record(s) with no day, surfaced not anchored:', _aNeedsDay.map(x => x.name).join(', '));
                        }
                        _anchorCtx = { cfg: _aCfg, dayIndex: _aIdx, dayParks: [_aDayCfg.park, _aDayCfg.startPark].filter(Boolean), dateStr: _aDayCfg.date || '', needsDay: _aNeedsDay };
                  }
            }
            if (!_anchorCtx) {
                  const _bRecs = (Array.isArray(heldReturns) ? heldReturns : []).filter(r => r && typeof r === 'object');
                  if (_bRecs.length) {
                        const _bDay = _bRecs.find(r => typeof r.day === 'number');
                        _anchorCtx = { cfg: { heldReturns: _bRecs, days: [] }, dayIndex: _bDay ? _bDay.day : 0, dayParks: [], dateStr: '' };
                  }
            }
      } catch (e) { console.log('[reoptimize] anchor context unresolved:', e.message); }

      // ------ Build cache context from new two-cache architecture ------------------------------------------------------
      const cacheCtx = await buildCacheContext(
              ['LAND_MAP', 'WAIT_PATTERNS', 'CROWD_FLOW', 'WALKING_ROUTES'],
              true // include dynamic (CURRENT_CLOSURES, TRIP_CONTEXT, etc.)
            );

      // -- Cache assertion (Safeguard 2) ---------------------------------
      const sectionCount = Object.keys(cacheCtx).length;
          console.log('cache_sections:', Object.keys(cacheCtx).join(','));
          if (sectionCount < 4) {
                  console.error('[reoptimize] CACHE EMPTY - aborting AI call. Got', sectionCount, 'sections, need 4');
                  return res.status(503).json({ error: 'Park intelligence cache unavailable. Please try again.', cache_sections: Object.keys(cacheCtx), sections_found: sectionCount });
          }
          // ------ Slice each section to target ~4,000 chars total ------------------------------------------------------------------
      const landMap = (cacheCtx.LAND_MAP || '').substring(0, 1200);
          const waitPatterns = (cacheCtx.WAIT_PATTERNS || '').substring(0, 1500);
          const crowdFlow = (cacheCtx.CROWD_FLOW || '').substring(0, 600);
          const walkRoutes = (cacheCtx.WALKING_ROUTES || '').substring(0, 500);
          const closures = (cacheCtx.CURRENT_CLOSURES|| '').substring(0, 300);
          const tripCtx = (cacheCtx.TRIP_CONTEXT || '').substring(0, 500);

      const parkIntelContext = [
              'LAND MAP AND ADJACENCY:\n' + landMap,
              'WAIT TIME PATTERNS BY ATTRACTION:\n' + waitPatterns,
              'CROWD FLOW BY TIME OF DAY:\n' + crowdFlow,
              'WALKING ROUTES BETWEEN LANDS:\n' + walkRoutes,
              'CURRENT CLOSURES:\n' + closures,
              'TRIP CONTEXT:\n' + tripCtx
            ].join('\n\n');

      // ------ Character intel ------------------------------------------------------------------------------------------------------------------------------------------------------------------
      const charIntel = await getCharacterIntel();
          const charContext = buildCharacterContext(charIntel, 2000);

      // ------ Build schedule items string ------------------------------------------------------------------------------------------------------------------------------
      const existingSections = (scheduleItems && Array.isArray(scheduleItems) && scheduleItems.length > 0)
            ? JSON.stringify([{ title: dayLabel || 'Schedule', entries: scheduleItems }])
              : null;

      console.log('[reoptimize] scheduleItems received:', scheduleItems ? scheduleItems.length : 'null', '| dayLabel:', dayLabel || 'none', '| tripDayDate:', tripDayDate || 'none', '| isInTrip:', isInTrip, '| existingSections:', existingSections ? 'built' : 'null');

      // PROMPT CACHING: deliberately OFF here (measured Oct 14, 2026).
      // Haiku 4.5 silently ignores cache_control on prefixes under 4,096
      // tokens; this prompt's stable prefix measures ~3,033 tokens, so a
      // breakpoint would be decorative. Do not add cache_control until
      // the stable prefix crosses 4,096. The usage log at the API call
      // keeps cache_creation/cache_read on record (zeros today).
      // ------ New system prompt (wait-first, walk-second, all-items preserved) ---------------
      var systemPrompt =
              'You are an expert Disneyland schedule optimizer. ' +
              'Your job is to reorder the schedule items provided to minimize time spent ' +
              'waiting in lines (PRIORITY 1) and minimize unnecessary walking between lands ' +
              '(PRIORITY 2). ' +
              '\n\nOPTIMIZATION RULES:' +
              '\n1. WAIT TIME is the top priority. Always move high-wait attractions to ' +
              'their lowest-wait time window based on the WAIT TIME PATTERNS provided.' +
              '\n2. WALKING is secondary. Among options with similar wait times, choose ' +
              'the sequence that keeps the group in the same land or adjacent lands.' +
              '\n3. NEVER drop, remove, or consolidate any items. Return EVERY item you ' +
              'receive, just reordered. If you receive 15 items, return exactly 15 items.' +
              '\n4. ANCHORED ITEMS: Never move dining reservations, confirmed shows, or ' +
              'any item with type "dining" that has isConfirmed=true. Keep them at their ' +
              'exact scheduled time.' +
              '\n5. CLOSURES ARE INFORMATIONAL ONLY: The rides in the schedule you receive were ALREADY checked against closures by the planner that built it -- every ride present is intended to be there. Do NOT drop or remove a ride because it appears in the CURRENT CLOSURES text (that text can be stale and is not date-aware). This rule never overrides Rule 3 (return every item). Use the closures text only to avoid reordering a ride into a time window when it is temporarily down.' +
              '\n6. ALL ITEM TYPES: Apply optimization to rides, dining, snacks, breaks, ' +
              'and photo stops. A snack stop should be in the same land as surrounding rides. ' +
              'A bathroom break should be near the next attraction.' +
              '\n7. PARK PRESENCE (ABSOLUTE - overrides wait/walking): At each moment the group is in EXACTLY ONE park. Every item (ride, dining, snack, break, character, and any Lightning Lane booking) at a given time MUST be in the park the group is physically in at that time. Do NOT reorder an item into a time when the group is in the other park. Do NOT move a Lightning Lane booking to a window when the group is not in that ride\'s park. Preserve the existing park sequence and any park-hop boundary in the schedule -- you may reorder WITHIN a park segment, but never move an attraction across a hop boundary into the wrong park, and never create a new hop. The group cannot travel between parks for a single ride. Park location is fixed; optimize only within it.' +
              '\n\nOUTPUT FORMAT (strict JSON only, no markdown):' +
              '\n{"sections":[{"title":"[park name]","entries":[' +
              '{"t":"8:00 AM","h":"Attraction Name","type":"ride",' +
              '"n":"Strategic note explaining why this timing","land":"Land Name"}' +
              ']}],"explanation":"One warm sentence explaining the overall strategy"}' +
              '\n\nPreserve ALL fields on every entry (type, n, land, topPick, veg, kids, ' +
              'isConfirmed, etc). Never shorten or remove note text (n field). ' +
              'The explanation should sound like a knowledgeable friend, not a system.' +
              (isInTrip
                       ? '\n\nMODE: In-trip. Use LIVE WAIT TIMES provided to make real-time decisions.'
                       : '\n\nMODE: Pre-trip. Use WAIT TIME PATTERNS and CROWD FLOW for the specific ' +
                         'day of week (' + (tripDayDate || '') + ') to predict optimal timing.');

      // ------ Inject park intelligence into system prompt ---------------------------------------------------------------------------------
      systemPrompt += '\n\n=== PARK INTELLIGENCE ===\n' + parkIntelContext;

      if (charContext) {
              systemPrompt += '\n\n=== ' + charContext + ' ===';
      }

      // ------ Dining and show preservation rules (unchanged from original) ---------------------------
      systemPrompt += '\n\n=== DINING AND SHOW PRESERVATION RULES ===';
          systemPrompt += '\nWhen reordering the schedule, NEVER modify the content of dining or show cards.';
          systemPrompt += '\nRules:';
          systemPrompt += '\n1. Preserve ALL fields on type "dining" and type "quickservice" cards:';
          systemPrompt += '\n h, n, topPick, veg, kids, land --- copy them exactly, word for word';
          systemPrompt += '\n7. topPick, veg, and kids fields MUST be copied as exact strings --- NEVER substitute with true, false, or any boolean value';
          systemPrompt += '\n2. Preserve ALL fields on type "show" cards: h, n, land';
          systemPrompt += '\n3. You MAY adjust the time slot of a quickservice card if needed for schedule flow';
          systemPrompt += '\n4. NEVER move a confirmed reservation (type "dining") more than 30 minutes from its original time --- it is a fixed anchor';
          systemPrompt += '\n5. NEVER replace a rich multi-line note with a generic one-liner';
          systemPrompt += '\n6. If you cannot preserve the original content, keep the card exactly as-is and do not move it';
          systemPrompt += '\n7. Preserve ALL fields on type "tip" cards: the entire note field must be kept exactly word for word.';
          systemPrompt += '\n Tip notes contain strategic park advice. Never shorten, summarize, or replace tip notes.';
          systemPrompt += '\n8. Preserve ALL fields on type "snack", type "photo", and type "character" cards exactly as-is.';
          systemPrompt += '\n These non-ride card types must never have their notes replaced with one-liners.';
          systemPrompt += '\n9. ONLY ride cards (type: "ride") may have their time slots adjusted during optimization.';
          systemPrompt += '\n Never replace any card note with a shorter version. Never genericize a specific note.';
          systemPrompt += '\n\nSCHEDULE COMPLETENESS RULE (STRICTLY ENFORCED):';
systemPrompt += '\nThe optimized schedule MUST run through actual park closing time. NEVER end before 10:00 PM.';
systemPrompt += '\nPark hours are in the PARK INTELLIGENCE section above - use them as the authoritative source.';
systemPrompt += '\nDisneyland summer hours are typically 11:00 PM or midnight. DCA is typically 10:00 PM or 11:00 PM.';
systemPrompt += '\nThe LAST scheduled item must be within 30 minutes of park closing time.';
systemPrompt += '\n  For 11 PM close: last activity must be 10:30 PM or later.';
systemPrompt += '\n  For midnight close: last activity must be 11:30 PM or later.';
systemPrompt += '\n  For 10 PM close: last activity must be 9:30 PM or later.';
systemPrompt += '\nAfter any nighttime show (fireworks, World of Color, Fantasmic!, Paint the Night):';
systemPrompt += '\n  ALWAYS schedule 3-5 additional rides from show end until 30 min before park closing.';
systemPrompt += '\n  NEVER end the schedule with a park exit card while park is still open 45+ more minutes.';
systemPrompt += '\nNEVER end a day at 8:50 PM or 9:00 PM unless that is confirmed park closing time from cache.';
systemPrompt += '\n\nRESTROOM BREAK RULE:';
          systemPrompt += '\nMaximum ONE restroom break before noon (morning). Maximum ONE restroom break after noon (afternoon).';
          systemPrompt += '\nNEVER place two restroom/break cards within 90 minutes of each other.';
          systemPrompt += '\nNEVER place a restroom break immediately before or after a snack card.';

      systemPrompt += '\n\nVIP TOUR RULE:'
          systemPrompt += '\nAny item with type "vip" or vip property set to true is a confirmed anchor - never move, remove, or reorder it.'
          systemPrompt += '\nThe VIP guide handles those items exclusively.'
          systemPrompt += '\nOnly reorder non-VIP items around the fixed VIP blocks.'
          systemPrompt += '\nTreat VIP items exactly like confirmed dining reservations.';

          if (_held.length) {
                systemPrompt += '\n\nHELD LIGHTNING LANE RETURNS (FIXED ANCHORS -- the same class as confirmed reservations):';
                for (const hr of _held) {
                      systemPrompt += '\n- ' + hr.ride + ': booked Lightning Lane return ' + hr.returnStart + ' \u2013 ' + hr.returnEnd + '. Keep this ride in the schedule at its booked return window. Never move it away from the booked return and never drop it.';
                }
          }

      // ------ Build date-specific crowd guidance ---------------------------------------------------------------------------------------------------------
      var crowdGuide = '';
          if (tripDayDate) {
                  var _dow = '';
                  try { _dow = new Date(tripDayDate + 'T12:00:00').toDateString().split(' ')[0]; } catch(e) {}
                  var _crowdMap = {
                            'Sun': 'Sundays are typically busy --- crowds peak mid-morning. Prioritize rope drop and Lightning Lane.',
                            'Mon': 'Mondays are moderate --- lighter than weekends. Good window for popular rides mid-morning.',
                            'Tue': 'Tuesdays are among the lightest crowd days. More flexibility throughout the day.',
                            'Wed': 'Wednesdays are light to moderate.',
                            'Thu': 'Thursdays are light. Excellent for popular attractions.',
                            'Fri': 'Fridays start light but get busier by afternoon as weekend crowds arrive.',
                            'Sat': 'Saturdays are the busiest day. Strict rope drop strategy essential.'
                  };
                  if (_dow && _crowdMap[_dow]) crowdGuide = 'TRIP DAY: ' + tripDayDate + ' (' + _dow + ')\nCROWD PATTERN: ' + _crowdMap[_dow] + '\n';
          }

      var modeContext = isInTrip
            ? 'MODE: In-trip --- reorder upcoming items using live wait times.\n' + (currentTime ? 'CURRENT TIME: ' + currentTime + '\n' : '') + (liveWaits ? 'LIVE WAIT TIMES:\n' + liveWaits + '\n' : '')
              : 'MODE: Pre-trip --- review the schedule against historical patterns and current park intelligence for the trip dates (you do NOT have live waits yet).\n'
                + 'SEVERITY GATE (important): This schedule was already built from the same historical data you have now, so DO check it, but only ACT on MAJOR problems. A MAJOR problem is something that would actually break the day: a ride or restaurant that is CLOSED/under refurbishment on the trip date but still in the schedule, a hard conflict (two things at once, a confirmed reservation ignored), or a ride placed squarely in its worst peak window when a clearly better same-day window exists. Fix those.\n'
                + 'IGNORE all MINOR things: do NOT nudge snack/meal times by a few minutes, do NOT make cosmetic reorderings, do NOT shuffle items that are already fine. Manufacturing small changes to look useful erodes trust.\n'
                + 'IF NOTHING MAJOR IS WRONG (the common case): return the schedule UNCHANGED and reassure the user warmly. Voice = a knowledgeable, calm friend who has already handled the planning. Confident and relaxed, never robotic, never salesy. Example tone: "Good news --- your plan is already in great shape for these dates. I have got your rope drop, your big rides, and your meals lined up in the right windows. Nothing worth changing right now. Once you are in the park and I can see live wait times, I will keep an eye out and reroute you on the fly if anything spikes." Adapt the wording naturally; do not copy it verbatim. No emoji.\n';

      // ------ Build user message ------------------------------------------------------------------------------------------------------------------------------------------------------------------------
      var userMessage =
              'SCHEDULE TO OPTIMIZE (' + scheduleItems.length + ' items):\n' +
              JSON.stringify(scheduleItems) +
              '\n\nDAY: ' + (dayLabel || '') +
              (isInTrip && currentTime ? '\nCURRENT TIME: ' + currentTime : '') +
              (isInTrip && liveWaits ? '\nLIVE WAITS:\n' + liveWaits.substring(0, 400) : '') +
              '\n\nPARK INTELLIGENCE:\n' +
              'WAIT PATTERNS:\n' + (cacheCtx.WAIT_PATTERNS || '').substring(0, 800) +
              '\nCROWD FLOW:\n' + (cacheCtx.CROWD_FLOW || '').substring(0, 400) +
              '\nLAND ADJACENCY (short):\n' + (cacheCtx.LAND_MAP || '').substring(0, 400) +
              '\nWALKING ROUTES:\n' + (cacheCtx.WALKING_ROUTES || '').substring(0, 300) +
              '\nCLOSURES:\n' + (cacheCtx.CURRENT_CLOSURES || '').substring(0, 200) +
              '\nTRIP CONTEXT:\n' + (cacheCtx.TRIP_CONTEXT || '').substring(0, 300) +
              (ridePrefsContext ? '\n\n' + ridePrefsContext : '');

      // Cap at 16000 (20 items ~11K chars, needs room)
      var cappedMessage = userMessage.substring(0, 16000);

      // -- B: Model is hardcoded above as MODEL --- never use req.body.model or any client value

      console.log('[reoptimize] scheduleItems JSON length:', JSON.stringify(scheduleItems).length);
          console.log('[reoptimize] building from scheduleItems:', scheduleItems.length);
          console.log('[reoptimize] userMessage length:', userMessage.length);
          console.log('[reoptimize] userMessage sample:', userMessage.substring(0, 300));
          const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
                  signal: controller.signal,
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
                  body: JSON.stringify({ model: MODEL, temperature: 0, max_tokens: 8000, system: systemPrompt, messages: [{ role: 'user', content: cappedMessage }] })
          });
          const data = await anthropicRes.json();
          console.log('[reoptimize] usage: input=' + ((data.usage && data.usage.input_tokens) ?? '?') + ' output=' + ((data.usage && data.usage.output_tokens) ?? '?') + ' cache_creation=' + ((data.usage && data.usage.cache_creation_input_tokens) ?? 0) + ' cache_read=' + ((data.usage && data.usage.cache_read_input_tokens) ?? 0));

      const rawText = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
          const stopReason = data.stop_reason || '';
          console.log('[reoptimize] raw response length:', rawText.length);
          console.log('[reoptimize] raw response sample:', rawText.substring(0, 200));
          console.log('[reoptimize] stop_reason:', stopReason);

      if (data.error) {
              console.error('Anthropic error:', JSON.stringify(data.error));
              return res.status(500).json({ error: data.error.message || JSON.stringify(data.error) });
      }

      console.log('model:', data.model, 'stop:', data.stop_reason, 'cache_sections:', Object.keys(cacheCtx).join(','));

      let text = '';
          for (const block of (data.content || [])) {
                  if (block.type === 'text') text += block.text;
          }

      if (!text) return res.status(200).json({ error: 'Empty response', stop_reason: data.stop_reason });

      let parsed = null;
          const fenceMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/);
          if (fenceMatch) try { parsed = JSON.parse(fenceMatch[1].trim()); } catch(e) {}
          if (!parsed) try { parsed = JSON.parse(text.trim()); } catch(e) {}
          if (!parsed) {
                  const m = text.match(/\{[\s\S]+\}/);
                  if (m) try { parsed = JSON.parse(m[0]); } catch(e) {}
          }

      if (parsed && parsed.sections && Array.isArray(parsed.sections)) {
              const normalized = parsed.sections.map(s => ({
                        title: s.title || '',
                        entries: (s.entries || []).map(normalizeEntry)
              }));
              // ---- ANCHOR STAMP RESTORE (deterministic; anchor fix lane
              // part 8, Nov 4, 2026 -- Claude anchor-lane ruling,
              // hardening point 1): the shipped plan's anchor stamps
              // come from the matching INPUT item, never from the
              // model's returned entry. Parts 4/7 passed the stamps
              // through from the model output (normalizeEntry's list),
              // but no real model has ever been observed echoing them --
              // notably _preBook, the client's {idx, item} restore
              // stash -- so a model that omits them would ship flag-less
              // anchor cards (invisible to the client's manual-edit
              // guard until the next regeneration), and a model that
              // altered them would ship the alteration. Now the input
              // is the only source: each output entry's seven stamp
              // fields are overwritten from its input counterpart, or
              // removed when the counterpart carries none.
              // MATCHER: the identity this handler already uses for an
              // entry -- normalized name (lowercase, punctuation
              // stripped, spaces collapsed: the same normalization as
              // the _norm defined for change detection below) + clock
              // time in minutes (_parseClock). Input items are queued
              // per key and consumed in order, so duplicate name+time
              // pairs match pairwise. An output entry with NO input
              // counterpart at its name+time (a card the model invented,
              // or an anchored card the model moved to a new time)
              // ships stamp-less, whatever the model emitted: the
              // stamps are the client-facing proof that a card IS a
              // booking, and only the input can prove it. (A held
              // return the model moves inside its booked window is the
              // one legal move that loses its stamps here; reservations
              // and the VIP window refuse such plans at the verify
              // below instead. The card is re-stamped at the next
              // regeneration; the RECORD is never affected.)
              const _STAMP_FIELDS = ['anchor', 'heldReturn', 'reservation', 'isConfirmed', 'vip', '_preBook', '_recordedInsert'];
              const _stampNorm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
              const _stampKey = (nm, t) => { const mn = _parseClock(t); return _stampNorm(nm) + '|' + (mn === null ? '?' : mn); };
              const _inStampsByKey = {};
              (Array.isArray(scheduleItems) ? scheduleItems : []).forEach(it => {
                      if (!it) return;
                      const k = _stampKey(it.h || it.title || it.name || '', it.t || it.time || '');
                      (_inStampsByKey[k] = _inStampsByKey[k] || []).push(it);
              });
              normalized.forEach(sec => (sec.entries || []).forEach(e => {
                      const k = _stampKey(e.h || '', e.t || '');
                      const _q = _inStampsByKey[k];
                      const _src = (_q && _q.length) ? _q.shift() : null;
                      for (const f of _STAMP_FIELDS) {
                            if (_src && _src[f] !== undefined) e[f] = _src[f];
                            else delete e[f];
                      }
                      // ---- DINING DETAILS RESTORE (Claude msg 241):
                      // the card's verified menu highlights (e.dining,
                      // including the stale marker's menuAsOf that the
                      // client's label/hide rule reads) come from the
                      // matching INPUT item, never from the model's
                      // returned entry -- the same sourcing rule as
                      // the anchor stamps above. The prompt already
                      // forbids modifying dining card content; this
                      // makes the highlights' (and their as-of label's)
                      // survival deterministic instead of dependent on
                      // the model echoing the object whole. A matched
                      // input card without highlights removes the
                      // model's: menu details the plan of record does
                      // not carry are not reoptimize's to invent.
                      if (_src) {
                            if (_src.dining && typeof _src.dining === 'object') e.dining = _src.dining;
                            else delete e.dining;
                      }
              }));
              // ---- CHANGE DETECTION: tell the client whether anything actually moved, so it can show an
              // honest result. The bug being fixed: the result sheet always said "N items reordered / Tap
              // Accept Changes" even when the severity gate correctly returned the schedule UNCHANGED -- the
              // client was inventing a count and always showing the Accept UI. The server is the only place
              // that can compare reliably, so we diff the optimized sequence against the input here and return
              // an explicit { changed, changeCount }. A card counts as "moved" if its time changed or its
              // position in the time-ordered sequence differs from the input. Identity = normalized title/name
              // so re-noted-but-same-slot cards don't read as changes.
              const _norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
              const _name = e => _norm(e.h || e.title || e.name || '');
              const _origByName = {};
              (Array.isArray(scheduleItems) ? scheduleItems : []).forEach(it => {
                      const k = _norm(it.h || it.title || it.name || '');
                      if (k) _origByName[k] = (it.t || it.time || '');
              });
              // ---- HELD-RETURN GUARD (deterministic; LL plan-side package,
              // Oct 8, 2026): the model must not emit a plan that drops a
              // held ride or moves it to a time that is neither its input
              // time nor inside its booked return window. On any violation
              // the optimized plan is NOT emitted: the response is the
              // input schedule unchanged, plus the named conflict(s).
              if (_held.length) {
                    const _inByName = {};
                    (Array.isArray(scheduleItems) ? scheduleItems : []).forEach(it => { const k = _norm(it.h || it.title || it.name || ''); if (k) _inByName[k] = (it.t || it.time || ''); });
                    const _outByName = {};
                    normalized.forEach(sec => (sec.entries || []).forEach(e => { const k = _norm(e.h || e.title || e.name || ''); if (k) _outByName[k] = (e.t || e.time || ''); }));
                    const _violations = [];
                    for (const hr of _held) {
                          const k = _norm(hr.ride);
                          const outT = _outByName[k];
                          const inT = _inByName[k];
                          if (outT === undefined) {
                                // "Dropped" requires the ride to have been IN the
                                // input plan. A held return for a ride the day
                                // never contained (manual Single Pass record,
                                // Oct 23, 2026 -- the generator left the ride out
                                // of the day and the leader bought it anyway)
                                // cannot be dropped by a proposal: refusing every
                                // optimize on that basis would strand the day
                                // behind a false conflict. The prompt above still
                                // instructs the model to place the ride at its
                                // booked window, and once any output includes it,
                                // the moved check below binds it like any other
                                // held ride.
                                if (inT !== undefined) { _violations.push({ ride: hr.ride, type: 'held-dropped', detail: 'Optimizing would have dropped ' + hr.ride + ', which has a booked Lightning Lane return (' + hr.returnStart + ' \u2013 ' + hr.returnEnd + ') \u2014 so your plan was kept unchanged.' }); }
                                continue;
                          }
                          if (outT !== inT) {
                                const outMin = _parseClock(outT);
                                if (outMin === null || outMin < hr.startMin || outMin > hr.endMin) {
                                      _violations.push({ ride: hr.ride, type: 'held-moved', detail: 'Optimizing would have moved ' + hr.ride + ' to ' + outT + ', away from its booked Lightning Lane return (' + hr.returnStart + ' \u2013 ' + hr.returnEnd + ') \u2014 so your plan was kept unchanged.' });
                                }
                          }
                    }
                    if (_violations.length) {
                          console.log('[reoptimize] held-return guard kept plan unchanged:', JSON.stringify(_violations.map(v => v.ride)));
                          return res.status(200).json({ sections: [{ title: dayLabel || 'Schedule', entries: (Array.isArray(scheduleItems) ? scheduleItems : []) }], explanation: 'Your plan is unchanged. ' + _violations.map(v => v.detail).join(' '), changed: false, changeCount: 0, heldReturnConflicts: _heldConflicts.concat(_violations) });
                    }
              }
              let changeCount = 0;
              const outEntries = [];
              normalized.forEach(sec => (sec.entries || []).forEach(e => outEntries.push(e)));
              // ---- ANCHOR VERIFY (deterministic; anchor fix lane part 2,
              // Nov 4, 2026 -- Claude msg 205 section 2, call site 2): the
              // shared verifyAnchorDay judges the model's plan against
              // EVERY anchor class with a record. Until now reservations
              // and the VIP window were protected here by prompt text
              // only -- the prompt even licensed a 30-minute reservation
              // drift -- and held returns get the lane's stricter reading
              // on top of the guard above: a plan for a day whose stored
              // schedule already lacks the booked return (pre-fix damage)
              // is refused and names the return, per msg 205. The
              // held-return guard above is unchanged and fires first for
              // the cases it has always caught; this check supplements
              // it. Same refusal shape as both guards: the input schedule
              // unchanged, the conflicts named. A failure INSIDE the
              // check itself never blocks a plan (fail-open, like the
              // post-generation call site): the other guards still ran.
              // The fail-open is LOUD (part 8): the catch logs the
              // exception with console.error, never silently.
              if (_anchorCtx) {
                    try {
                          const _aCatCtx = await buildCacheContext(['CATALOG']);
                          const _aCatalog = buildCatalogIndex(_aCatCtx.CATALOG);
                          const _aVenues = correctVenueServices(parseCatalogVenues(_aCatCtx.CATALOG));
                          const _aSkip = [...((_anchorCtx.cfg.ridePreferences && _anchorCtx.cfg.ridePreferences.skip) || []), ...(_anchorCtx.cfg.avoidWater === true ? ["Tiana's Bayou Adventure", 'Grizzly River Run'] : [])];
                          const _aClosed = [...new Set(closedNamesFromProse(cacheCtx.CURRENT_CLOSURES, _anchorCtx.dateStr, Object.values(_aCatalog).map(e => e && e.name).filter(Boolean)))];
                          const _av = verifyAnchorDay(outEntries, _anchorCtx.cfg, { dayIndex: _anchorCtx.dayIndex, catalog: _aCatalog, venues: _aVenues, closedNames: _aClosed, bannedNames: _aSkip, dayParks: _anchorCtx.dayParks });
                          if (!_av.ok) {
                                console.log('[reoptimize] anchor verify kept plan unchanged:', JSON.stringify(_av.violations.map(v => v.kind + ':' + v.name)));
                                const _aResp = { sections: [{ title: dayLabel || 'Schedule', entries: (Array.isArray(scheduleItems) ? scheduleItems : []) }], explanation: 'Your plan is unchanged. ' + _av.violations.map(v => v.detail).join(' '), changed: false, changeCount: 0, anchorConflicts: _av.violations };
                                if (_anchorCtx.needsDay && _anchorCtx.needsDay.length) _aResp.anchorRecordsNeedingDay = _anchorCtx.needsDay;
                                const _aHeld = _av.violations.filter(v => v.kind && v.kind.indexOf('held-return') === 0).map(v => ({ ride: v.name, type: v.kind, detail: v.detail }));
                                const _aAllHeld = _heldConflicts.concat(_aHeld);
                                if (_aAllHeld.length) _aResp.heldReturnConflicts = _aAllHeld;
                                return res.status(200).json(_aResp);
                          }
                    } catch (e) { console.error('[reoptimize] anchor verify failed (reoptimize post-check seam; plan judged by the other guards only):', e); }
              }
              // ---- REMAINDER-SCOPE GUARD (deterministic; Claude ruling,
              // Oct 22, 2026): when the reworked day is TODAY at the park,
              // items that start before the park-local cutoff (now - 30m)
              // may only pass through verbatim -- the model must not move
              // them, drop them, or move anything else into that
              // already-lived window. Multiset comparison on (name, time)
              // pairs, so duplicate names at different times stay exact.
              // Same refusal shape as the held-return guard above: the
              // input plan is returned UNCHANGED with named conflicts.
              if (_scopeCtx) {
                    const _cut = _scopeCtx.cutoffMin;
                    const _pair = (nm, mn) => nm + '|' + mn;
                    const _inPast = {}, _outPast = {}, _inNames = {}, _outNames = {}, _pairLabel = {};
                    (Array.isArray(scheduleItems) ? scheduleItems : []).forEach(it => {
                          const k = _name(it); if (!k) return;
                          const mn = _parseClock(it.t || it.time || '');
                          if (mn === null) return;
                          (_inNames[k] = _inNames[k] || []).push(mn);
                          if (mn < _cut) { const pk = _pair(k, mn); _inPast[pk] = (_inPast[pk] || 0) + 1; if (!_pairLabel[pk]) _pairLabel[pk] = { name: (it.h || it.title || it.name || ''), t: (it.t || it.time || '') }; }
                    });
                    outEntries.forEach(e => {
                          const k = _name(e); if (!k) return;
                          const mn = _parseClock(e.t || e.time || '');
                          if (mn === null) return;
                          (_outNames[k] = _outNames[k] || []).push(mn);
                          if (mn < _cut) { const pk = _pair(k, mn); _outPast[pk] = (_outPast[pk] || 0) + 1; if (!_pairLabel[pk]) _pairLabel[pk] = { name: (e.h || e.title || e.name || ''), t: (e.t || e.time || '') }; }
                    });
                    const _scopeViolations = [];
                    const _movedNames = {};
                    Object.keys(_inPast).forEach(pk => {
                          const missing = _inPast[pk] - (_outPast[pk] || 0);
                          if (missing <= 0) return;
                          const nm = pk.substring(0, pk.lastIndexOf('|'));
                          const lbl = _pairLabel[pk] || { name: nm, t: '' };
                          const movedTo = (_outNames[nm] || []).find(x => _pair(nm, x) !== pk);
                          if (movedTo !== undefined) _movedNames[nm] = true;
                          for (let i = 0; i < missing; i++) {
                                if (movedTo !== undefined) _scopeViolations.push({ name: lbl.name, type: 'past-item-moved', detail: 'Optimizing would have moved ' + lbl.name + ' (' + lbl.t + '), which is already past (before the ' + _scopeFmtMin(_cut) + ' cutoff) \u2014 so your plan was kept unchanged.' });
                                else _scopeViolations.push({ name: lbl.name, type: 'past-item-dropped', detail: 'Optimizing would have dropped ' + lbl.name + ' (' + lbl.t + '), which is already past (before the ' + _scopeFmtMin(_cut) + ' cutoff) \u2014 so your plan was kept unchanged.' });
                          }
                    });
                    Object.keys(_outPast).forEach(pk => {
                          const extra = _outPast[pk] - (_inPast[pk] || 0);
                          if (extra <= 0) return;
                          const nm = pk.substring(0, pk.lastIndexOf('|'));
                          if (_movedNames[nm]) return; // already reported as that item's move
                          const lbl = _pairLabel[pk] || { name: nm, t: '' };
                          for (let i = 0; i < extra; i++) _scopeViolations.push({ name: lbl.name, type: 'moved-into-past', detail: 'Optimizing would have moved ' + lbl.name + ' to ' + lbl.t + ', into the part of the day that has already happened (before the ' + _scopeFmtMin(_cut) + ' cutoff) \u2014 so your plan was kept unchanged.' });
                    });
                    if (_scopeViolations.length) {
                          console.log('[reoptimize] scope guard kept plan unchanged:', JSON.stringify(_scopeViolations.map(v => v.type + ':' + v.name)));
                          const _svResp = { sections: [{ title: dayLabel || 'Schedule', entries: (Array.isArray(scheduleItems) ? scheduleItems : []) }], explanation: 'Your plan is unchanged. ' + _scopeViolations.map(v => v.detail).join(' '), changed: false, changeCount: 0, scopeConflicts: _scopeViolations };
                          if (_anchorCtx && _anchorCtx.needsDay && _anchorCtx.needsDay.length) _svResp.anchorRecordsNeedingDay = _anchorCtx.needsDay;
                          if (_heldConflicts.length) _svResp.heldReturnConflicts = _heldConflicts;
                          return res.status(200).json(_svResp);
                    }
              }
              outEntries.forEach(e => {
                      const k = _name(e);
                      if (!k) return;
                      const origT = _origByName[k];
                      const newT = (e.t || e.time || '');
                      // a card is "changed" if it is new, or its time slot moved
                      if (origT === undefined || origT === '' || origT !== newT) changeCount++;
              });
              const changed = changeCount > 0;
              const _respObj = { sections: normalized, explanation: parsed.explanation || 'Schedule optimized.', changed: changed, changeCount: changeCount };
              if (_heldConflicts.length) _respObj.heldReturnConflicts = _heldConflicts;
              if (_anchorCtx && _anchorCtx.needsDay && _anchorCtx.needsDay.length) _respObj.anchorRecordsNeedingDay = _anchorCtx.needsDay;
              return res.status(200).json(_respObj);
      }

      return res.status(200).json({ error: 'Parse failed', raw: text.substring(0, 8000) });

    } catch (e) {
          if (e.name === 'AbortError') {
                  return res.status(504).json({ error: 'AI request timed out' });
          }
          console.error('Handler error:', e.message);
          return res.status(500).json({ error: e.message });
    } finally {
          clearTimeout(timeout);
    }
}

handler.config = { maxDuration: 60 };
export default handler;
// Named exports for test/reoptimize-scope.test.mjs (the platform uses
// the default export; these exist so the guard's pure helpers can be
// unit-tested directly).
export { _scopeParkTimezone, _scopeParseDay, _scopeResolveDay, _scopeParkNow, _scopeFmtMin, _anchorDayIndex };
