// api/lib/park-hours.js
// The ONE shared park-hours time parse (Claude msg 228, item 4 — the
// midnight-close fix). Every consumer of park open/close times — the
// cron-cache validator, the generateschedule line parser, the schedule
// engine, the ride-alert monitor — parses through here, so the rule can
// never drift between copies again.
//
// THE RULE: a close at or before the opening time is AFTER MIDNIGHT, so
// add 24 hours. Disneyland closes at midnight on many nights (stored
// close "00:00") and after midnight on special nights (New Year's Eve,
// "01:00"). Read naively, "00:00" is minute 0 — the START of the day —
// and every consumer downstream (scaffold horizon, run-to-close anchor,
// headliner evening edge, completeness rule, ride alerts) then treats
// the park as closed before it opened. The builder keeps storing what
// the parks publish; the normalization lives here, at parse time.
//
// The two client pages (app.html, pretrip.html) cannot import this
// module — they carry the rule as mirrored inline code, pinned to the
// same fixture outcomes by test/park-hours-midnight.test.mjs.

export const DAY_MINUTES = 24 * 60; // 1440

// Parse one stored park-hours time to its parts, or null when the value
// is not a recognizable time. Accepts exactly the shapes the cache
// normalizer has always accepted: "8:00" / "08:00" (24-hour) and
// "8:00 PM" / "12:00 AM" (12-hour). Minutes must be 0–59; a 24-hour
// hour must be 0–23; a 12-hour hour must be 1–12.
export function parseParkTime(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?$/);
  if (!m) return null;
  let hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (mm > 59) return null;
  if (m[3]) {
    if (hh < 1 || hh > 12) return null;
    if (m[3].toLowerCase() === 'pm') { if (hh !== 12) hh += 12; }
    else if (hh === 12) hh = 0;
  } else if (hh > 23) return null;
  return { hh, mm, minutes: hh * 60 + mm };
}

// Minutes since midnight (clock-face, no day adjustment), or null.
export function parkTimeToMinutes(value) {
  const p = parseParkTime(value);
  return p ? p.minutes : null;
}

// Canonical stored form "HH:MM", or null. (The cache builder stores
// this; the stored close for a midnight close stays "00:00" — what the
// parks publish — never "24:00".)
export function canonicalParkTime(value) {
  const p = parseParkTime(value);
  if (!p) return null;
  return String(p.hh).padStart(2, '0') + ':' + String(p.mm).padStart(2, '0');
}

// THE RULE, on an already-parsed pair: a close at or before the open is
// after midnight. Non-numeric input passes through untouched so callers
// keep their own null handling.
export function normalizeCloseMin(openMin, closeMin) {
  if (typeof openMin !== 'number' || typeof closeMin !== 'number') return closeMin;
  return closeMin <= openMin ? closeMin + DAY_MINUTES : closeMin;
}

// One park's stored { open, close } pair -> { openMin, closeMin } with
// the close normalized onto the park-day clock (1440 = midnight close,
// 1500 = 1:00 AM close), or null when either side is unparseable.
export function parkDayMinutes(openRaw, closeRaw) {
  const openMin = parkTimeToMinutes(openRaw);
  const closeRawMin = parkTimeToMinutes(closeRaw);
  if (openMin === null || closeRawMin === null) return null;
  return { openMin, closeMin: normalizeCloseMin(openMin, closeRawMin) };
}

// A clock time read ON a park day — a schedule item's start, a return
// window's end — expressed in minutes since midnight: a time BEFORE the
// day's open belongs to the following night (the day runs past
// midnight), so it moves +24h onto the park-day clock. Times at or
// after the open are already on the day's clock. Negative (unparseable
// sentinel) and non-numeric values pass through untouched.
export function dayClockMin(rawMin, openMin) {
  if (typeof rawMin !== 'number' || rawMin < 0 || typeof openMin !== 'number') return rawMin;
  return rawMin < openMin ? rawMin + DAY_MINUTES : rawMin;
}
