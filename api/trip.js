// api/trip.js - Trip code registry handler
import { put, list, del } from '@vercel/blob';
// Namespace import for ONE symbol: BlobPreconditionFailedError, used
// with instanceof by the registry guard below. A namespace import (not
// a named one) so test stubs that redirect @vercel/blob without
// exporting the error class degrade gracefully instead of failing to
// link -- isPreconditionFailed then falls back to the message check.
import * as blobSdk from '@vercel/blob';
import { matchesKey } from './lib/blob.js';
// validateSchedule is intentionally NOT imported here: saves must not rewrite schedules (see note in the POST handler).
// scaffold.js IS imported, but only for the read-only trip-level surfacing
// computation (computeTripSurfacing) in the POST handler: it reads the final
// stored schedule and reports; it never mutates anything.
import { buildCatalogIndex, computeTripSurfacing, parseCatalogVenues, correctVenueServices, scanTripProseForwardFlags, verifyAnchorDay, closedNamesForDate, closedNamesFromProse, parseReservationEntry } from './scaffold.js';
// Plan-changed notifications (restoration step iv): this POST is the single
// persistence seam for schedules, so the material-change diff, the schedule
// version stamp, and the notify call all live here (see api/plan-changed.js).
import { notePlanChange, diffScheduleDays, safeDeviceToken } from './plan-changed.js';
// Poll-backstop episodes (Claude msg 94 (i)): the GET response carries the
// trip's recorded push episodes so the client's ~10s foreground poll can
// render any the native shell never handed to its push listener.
import { readEpisodesForPoll, readBookingDone, bookingEpisodesForGuest, guestCoordinationBody, deviceEvidenceHash } from './push-episodes.js';

// Secret path-prefix hardening: the registry and per-trip blobs live
// behind an unguessable path segment so their fixed public URLs are no
// longer guessable. All salted key construction lives in
// api/lib/salt-paths.js (one home): there is a single salted tier --
// reads and writes use the salted path only, and key construction
// throws when no salt is configured (fail closed, Dec 10, 2026).
// Never log a salted key or full pathname.
import { registryReadKeys, registryWriteKey, tripReadKeys, tripWriteKey, draftReadPrefixes, draftWriteKey } from './lib/salt-paths.js';

// --- Registry guard (Claude msg 237 section 2) ------------------------------
// The registry is a shared read-modify-write blob: it backs trip-code
// validation, so a write computed from a failed or stale read can drop
// live codes. (The pre-guard readRegistry returned {} on ANY failure,
// and init_registry then wrote that empty object back over the real
// registry.) The guard therefore has two halves:
//
// READS classify the one salted tier: FOUND (blob fetched and
// parsed), MISSING (no blob at the salted key), or UNREADABLE (a blob
// exists but list/fetch/parse failed -- a hard error). An UNREADABLE
// registry never feeds a write: treating it as empty is how registries
// get clobbered. Callers see readRegistry() throw
// RegistryUnreadableError, which fails the request before any write
// can happen.
//
// WRITES are conditional. updateRegistry(mutate) reads fresh state,
// applies mutate to that state, and writes back guarded by the ETag of
// the version the mutation was computed from (@vercel/blob put ifMatch;
// the list() results carry each blob's etag). A precondition failure
// means another writer landed first: re-read, re-apply, retry
// (bounded), then fail loudly -- a mutation is never force-written over
// a version it did not see. When no registry exists yet, the write is
// create-only (allowOverwrite: false), so a concurrent first write is
// never silently overwritten either.
//
// One refinement on MISSING (Dec 10, 2026, Claude msg 241): a missing
// registry is the legitimate state of a brand-new store ONLY while no
// trips exist. Once trip blobs exist, a missing registry means the
// registry was deleted under a live store -- recreating it from one
// caller's entries would silently strand every other trip (its code
// stops resolving). updateRegistry therefore inventories the trips
// namespace on the MISSING path only (a path that never runs once the
// store exists, so the extra list costs nothing in production): any
// trip blob present, or a failed inventory, refuses the write with
// RegistryUnreadableError before anything is written.
class RegistryUnreadableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryUnreadableError';
  }
}

function isPreconditionFailed(e) {
  const C = blobSdk.BlobPreconditionFailedError;
  if (C && e instanceof C) return true;
  // The SDK's error classes set no distinguishing .name; the message is
  // the fallback signal ("Precondition failed: ETag mismatch.").
  return !!e && /precondition failed/i.test(e.message || '');
}

// Reads the registry at its single salted key. Resolves
// { found, key, data, etag }: etag is the blob's current ETag. A
// missing blob is MISSING ({ found: false }); a blob that exists but
// cannot be listed, fetched, or parsed throws RegistryUnreadableError.
async function readRegistryState() {
  const key = registryReadKeys()[0];
  let blobs;
  try {
    ({ blobs } = await list({ prefix: key }));
  } catch (e) {
    throw new RegistryUnreadableError('trip registry list failed: ' + e.message);
  }
  if (!blobs || !blobs.length) {
    return { found: false, key: null, data: {}, etag: null }; // MISSING
  }
  const blob = blobs[0];
  let resp;
  try {
    resp = await fetch(blob.url);
  } catch (e) {
    throw new RegistryUnreadableError('trip registry fetch failed: ' + e.message);
  }
  if (!resp.ok) {
    throw new RegistryUnreadableError('trip registry fetch failed (HTTP ' + resp.status + ')');
  }
  let data;
  try {
    data = await resp.json();
  } catch (e) {
    throw new RegistryUnreadableError('trip registry parse failed: ' + e.message);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RegistryUnreadableError('trip registry content is not a JSON object');
  }
  return { found: true, key, data, etag: blob.etag || null };
}

async function readRegistry() {
  return (await readRegistryState()).data;
}

// The salted trips namespace prefix: every per-trip blob lives beside
// the registry at <segment>/trip_<tripId>.json. Derived from the
// registry's own write key, so the segment comes from salt-paths.js
// like every other salted path; the value is never logged.
function saltedTripsPrefix() {
  const regKey = registryWriteKey();
  return regKey.slice(0, regKey.lastIndexOf('/') + 1) + 'trip_';
}

// assertRegistryMayBeCreated(): the MISSING-path anomaly guard. A
// registry may be created fresh only over a store holding no trips;
// if trip blobs exist -- or the inventory itself fails -- the missing
// registry is an anomaly, not a first run, and this throws
// RegistryUnreadableError so the request fails before any write.
async function assertRegistryMayBeCreated() {
  let blobs;
  try {
    ({ blobs } = await list({ prefix: saltedTripsPrefix(), limit: 1 }));
  } catch (e) {
    throw new RegistryUnreadableError('trip registry is missing and the trips inventory failed: ' + e.message);
  }
  if (blobs && blobs.length) {
    throw new RegistryUnreadableError('trip registry is missing but trip data exists: refusing to recreate the registry');
  }
}

const REGISTRY_WRITE_ATTEMPTS = 3;

// updateRegistry(mutate): the ONLY path that writes the registry.
// mutate(currentRegistry) returns the next registry (it may mutate and
// return its argument; it runs again on fresh state after a lost race,
// so it must be a pure function of the registry it is given). Resolves
// { data, changed }; rejects on UNREADABLE (before any write) and when
// the conditional write cannot land within the attempt bound.
async function updateRegistry(mutate) {
  let lastError = null;
  for (let attempt = 0; attempt < REGISTRY_WRITE_ATTEMPTS; attempt++) {
    const state = await readRegistryState(); // throws on UNREADABLE: no write
    if (!state.found) {
      // MISSING: first creation is allowed only over a trips
      // namespace that is still empty -- a missing registry under
      // live trips is an anomaly and refuses here, before mutate
      // runs or anything is written. (FOUND/UNREADABLE paths never
      // pay for the inventory.)
      await assertRegistryMayBeCreated();
    }
    const next = mutate(JSON.parse(JSON.stringify(state.data)));
    if (state.found && JSON.stringify(next) === JSON.stringify(state.data)) {
      return { data: state.data, changed: false };
    }
    const opts = {
      access: 'public',
      addRandomSuffix: false,
      contentType: 'application/json'
    };
    if (state.found && state.key === registryWriteKey()) {
      // The version the mutation was computed from lives at the write
      // key: overwrite only if it is still that version.
      opts.allowOverwrite = true;
      if (state.etag) opts.ifMatch = state.etag;
    } else {
      // No blob at the write key yet (genuine first creation):
      // create-only, so a concurrent first write is never silently
      // overwritten either.
      opts.allowOverwrite = false;
    }
    try {
      await put(registryWriteKey(), JSON.stringify(next), opts);
      return { data: next, changed: true };
    } catch (e) {
      lastError = e;
      if (isPreconditionFailed(e)) continue; // another writer landed: re-read, re-apply
      if (!state.found || state.key !== registryWriteKey()) {
        // A create-only write failed: if a registry has since appeared
        // at the write key, that explains it -- loop and re-apply on
        // top of the fresh state instead of failing the request.
        const probe = await readRegistryState().catch(() => null);
        if (probe && probe.found && probe.key === registryWriteKey()) continue;
      }
      throw e;
    }
  }
  throw lastError || new Error('trip registry write failed: contention');
}

// --- Code-pair issuance (restoration step i, Oct 8, 2026) -------------------
// Every trip is a PAIR of codes from birth: a leader code (registry role
// 'admin') and a guest code (role 'guest', view-only). The registry is the
// source of role: the guest code exists as its own registry entry, written
// here at issuance -- role is NEVER derived by parsing a code's suffix at
// request time. deriveGuestCode is an ISSUANCE-time naming rule only (the
// -G form, following the code-pair convention from the May 2026 design:
// 'TPCPTEST01-A' -> 'TPCPTEST01-G'; a bare leader code gains '-G').
// A leader code that itself ends in -G cannot be paired safely by rule and
// is left unpaired (deriveGuestCode returns null).
function deriveGuestCode(leaderCode) {
  if (typeof leaderCode !== 'string' || !leaderCode) return null;
  if (/-g$/i.test(leaderCode)) return null;
  if (/-a$/i.test(leaderCode)) return leaderCode.slice(0, -1) + 'G';
  return leaderCode + '-G';
}

// Mint (or re-sync) the guest half of a leader entry's pair, IN PLACE on the
// registry object. Returns the guest code when the pair exists after the
// call, null when this entry cannot be paired. Mutates the registry only
// when something actually changed, and reports that via the return of
// ensureGuestPair below -- callers persist via ensureGuestPair.
function mintGuestPair(registry, leaderCode) {
  const entry = registry && registry[leaderCode];
  if (!entry || entry.role !== 'admin') return null;
  let g = (typeof entry.guestCode === 'string' && entry.guestCode) ? entry.guestCode : deriveGuestCode(leaderCode);
  if (!g) return null;
  const existing = registry[g];
  if (existing && existing.tripId !== entry.tripId) return null; // code owned by another trip -- never steal it
  let changed = false;
  if (entry.guestCode !== g) { entry.guestCode = g; changed = true; }
  if (!existing) {
    registry[g] = {
      tripId: entry.tripId,
      role: 'guest',
      status: entry.status || 'active',
      expires: entry.expires,
      leaderCode: leaderCode,
      pairedAt: new Date().toISOString()
    };
    changed = true;
  } else {
    // Re-sync the guest entry's lifecycle fields from the leader entry so a
    // pair can never drift apart on status/expiry.
    if (existing.role !== 'guest') { existing.role = 'guest'; changed = true; }
    if (existing.leaderCode !== leaderCode) { existing.leaderCode = leaderCode; changed = true; }
    if ((existing.status || '') !== (entry.status || '')) { existing.status = entry.status; changed = true; }
    if ((existing.expires || '') !== (entry.expires || '')) { existing.expires = entry.expires; changed = true; }
  }
  return changed ? g : (existing || entry.guestCode ? g : null);
}

// ensureGuestPair(registry, code): pair a validated leader entry if it is
// not paired yet, persisting the registry when (and only when) the mint
// changed something. Used by (a) init_registry at trip creation -- the pair
// is born with the trip -- and (b) the validated read/save paths as the
// BACKFILL for pre-pair legacy trips (Claude msg 70: backfill approved;
// this writes the REGISTRY only -- a trip's schedule blob is never touched
// by pairing, and the tripConfig.guestCode stamp below happens only inside
// a leader save the leader themselves initiated).
async function ensureGuestPair(registry, leaderCode) {
  // Fast path on the caller's already-read registry: pair already
  // minted (or not pairable) -- no write, exactly as before.
  const probe = JSON.parse(JSON.stringify(registry));
  const g = mintGuestPair(probe, leaderCode);
  if (!g) return null;
  if (JSON.stringify(probe) === JSON.stringify(registry)) return g;
  try {
    // Persist through the registry guard: the mint is re-applied to a
    // fresh, conditionally-written state, never to the caller's
    // possibly-stale copy.
    const { data } = await updateRegistry((reg) => { mintGuestPair(reg, leaderCode); return reg; });
    // Re-sync the caller's copy from the persisted state: the save path
    // reads entry.guestCode off it for the tripConfig stamp below.
    for (const k of Object.keys(registry)) if (!(k in data)) delete registry[k];
    Object.assign(registry, data);
    const entry = registry[leaderCode];
    return (entry && entry.guestCode) || g;
  } catch (e) {
    console.warn('[trip] guest-pair registry write failed (pairing deferred):', e.message);
    return g;
  }
}

function sanitizeJson(text) {
  const lastBrace = text.lastIndexOf('}}');
  if (lastBrace > -1) return text.substring(0, lastBrace + 2);
  return text;
}

async function readTripBlob(tripId) {
  try {
    // The single salted read key: a blob there is the trip.
    for (const key of tripReadKeys(tripId)) {
      const { blobs } = await list({ prefix: key });
      if (blobs && blobs.length) {
        const resp = await fetch(blobs[0].url + '?t=' + Date.now());
        if (!resp.ok) return null;
        const rawText = await resp.text();
        return JSON.parse(sanitizeJson(rawText));
      }
    }
    return null;
  } catch (e) { return null; }
}

async function writeTripBlob(tripId, tripData) {
  await put(tripWriteKey(tripId), JSON.stringify(tripData), {
    access: 'public',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'application/json'
  });
}

// Onboarding drafts (Oct 7, 2026 -- Claude's guardrails, load-bearing after
// the BCDIS2026-A incident): autosave drafts from the onboarding flow live
// in a SEPARATE blob namespace keyed by trip CODE. A draft write can never
// touch the live trip blob; a draft becomes a real trip only when the
// client promotes it through the normal POST save path above. Draft keys
// are salted exactly like the trip keys (Nov 12, 2026): the blob store is
// public, so a code-derived pathname without the salt segment would itself
// be an access path -- the registry check gates the API route only, never
// a direct blob fetch. Writes and reads both use the single salted prefix
// from api/lib/salt-paths.js (same pattern as the trip reads above).
const draftKey = draftWriteKey;

// Log-safe rendering of a trip code for [trip-draft] lines: the code
// alphabet only, length-capped -- a hostile code string must never
// inject extra lines into the log. Codes themselves are not secrets
// (they are the lookup key every endpoint already logs around); draft
// payload contents are NEVER logged.
function safeCodeForLog(c) {
  const s = String(c == null ? '' : c).replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 64);
  return s || '(none)';
}

async function writeDraftBlob(code, payload) {
  await put(draftKey(code), JSON.stringify(payload), {
    access: 'public',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'application/json'
  });
}

// Reads are suffix-tolerant (a stray suffixed variant never hides the
// draft): list the code's prefix, match the exact-or-suffixed pathname,
// and take the newest by upload time.
async function readDraftBlob(code) {
  try {
    // The single salted drafts prefix (same pattern as readTripBlob).
    for (const prefix of draftReadPrefixes()) {
      const found = await readDraftBlobAt(prefix, code);
      if (found) return found;
    }
    return null;
  } catch (e) {
    // Fail-soft for the reader (a draft read failure reads as "no
    // draft" and must never break onboarding resume) -- but LOUD: a
    // silent null here is how infra failures masquerade as "the guest
    // never had a draft".
    console.warn('[trip-draft] read failed code=' + safeCodeForLog(code) + ' (reporting no draft)');
    return null;
  }
}

// Reads one namespace (the given drafts prefix) for the code's draft.
async function readDraftBlobAt(prefix, code) {
    const { blobs } = await list({ prefix: prefix + code });
    if (!blobs || !blobs.length) return null;
    const escPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const esc = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('^' + escPrefix + esc + '(-[^/]*)?\\.json$');
    const matches = blobs.filter(b => b && re.test(b.pathname || ''));
    if (!matches.length) return null;
    matches.sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));
    const resp = await fetch((matches[0].downloadUrl || matches[0].url) + '?t=' + Date.now());
    if (!resp.ok) return null;
    return await resp.json();
}

// Cache sections for the trip-level surfacing computation: the SAME blobs and
// sections the generator reads (stable CATALOG; dynamic CLOSURES +
// CURRENT_CLOSURES), read the same way generateschedule's buildCacheContext
// reads them. Best-effort: any failure yields an empty context and the
// surfacing computation simply finds no closures.
async function readSurfacingCache() {
  const out = {};
  const readBlob = async (key) => {
    const { blobs } = await list({ prefix: key });
    if (!blobs || !blobs.length) return null;
    const resp = await fetch(blobs[0].downloadUrl || blobs[0].url);
    if (!resp.ok) return null;
    return await resp.json();
  };
  const section = (data, name) => {
    const sections = (data && data.data && data.data.sections) || {};
    const v = sections[name];
    if (v === undefined || v === null) return undefined;
    return typeof v === 'string' ? v : JSON.stringify(v);
  };
  await Promise.all([
    (async () => {
      try {
        const d = await readBlob('twize/park_intel_dl_stable.json');
        const v = d && section(d, 'CATALOG');
        if (v !== undefined) out.CATALOG = v;
      } catch (e) { console.warn('[trip] surfacing stable cache read failed:', e.message); }
    })(),
    (async () => {
      try {
        const d = await readBlob('twize/park_intel_dl_dynamic.json');
        if (d) {
          const cl = section(d, 'CLOSURES');
          if (cl !== undefined) out.CLOSURES = cl;
          const cc = section(d, 'CURRENT_CLOSURES');
          if (cc !== undefined) out.CURRENT_CLOSURES = cc;
          // DINING_CLOSURES rides along for the POST anchor verify's
          // closed-venue expectations (anchor fix lane part 2); the
          // surfacing computation ignores the extra key.
          const dc = section(d, 'DINING_CLOSURES');
          if (dc !== undefined) out.DINING_CLOSURES = dc;
        }
      } catch (e) { console.warn('[trip] surfacing dynamic cache read failed:', e.message); }
    })()
  ]);
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const ADMIN_KEY = (process.env.ADMIN_KEY || '').toLowerCase();

  // GET: look up a code
  if (req.method === 'GET') {
    // Per-user schedule data must never be cached by the browser or Vercel edge --
    // stale reads after a rebuild were showing old schedules. Force a fresh read every time.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const code = (req.query.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Missing code' });

    const registry = await readRegistry();
    const entry = registry[code];
    if (!entry) return res.status(404).json({ error: 'Code not found', valid: false });

    if (entry.status !== 'active') return res.status(403).json({ error: 'Code inactive', valid: false });

    if (entry.expires) {
      const expDate = new Date(entry.expires + 'T23:59:59Z');
      if (expDate < new Date()) return res.status(403).json({ error: 'Code expired', expires: entry.expires, valid: false });
    }


    // Onboarding draft read (Oct 7, 2026): GET ?code=X&draft=1 returns the
    // autosave draft for the code (registry auth above applies unchanged).
    // A tombstone payload ({ draft: null }) reads as "no draft".
    if (req.query.draft === '1') {
      const stored = await readDraftBlob(code);
      const hasDraft = !!(stored && stored.draft != null);
      console.log('[trip-draft] read code=' + safeCodeForLog(code) + ' hasDraft=' + hasDraft);
      return res.status(200).json({
        valid: true,
        tripId: entry.tripId,
        hasDraft,
        draft: hasDraft ? stored.draft : null,
        updatedAt: stored ? (stored.updatedAt || null) : null
      });
    }

    // Check if trip data exists
    let tripData = await readTripBlob(entry.tripId);
    const hasTrip = !!tripData;

    // Poll-backstop episodes recorded for THIS code (msg 94 (i) + (iv)):
    // retention-pruned, today-Pacific only. Older clients ignore the
    // field; the current client's blob poll renders the unpresented
    // ones through the foreground push handler.
    // Channel dedupe (Oct 22 ruling): the poll presents its device
    // token as ?dt=; episodes already delivered to that device as a
    // native push are excluded for it (booking carved out). Clients
    // that send no token (older builds, web preview) get the full list
    // and rely on the client's own presentation policy instead.
    const _viewerToken = safeDeviceToken((req.query && req.query.dt) || '');
    const episodes = await readEpisodesForPoll(code, undefined, _viewerToken ? deviceEvidenceHash(_viewerToken) : '');

    // Guest booking fan-out (Claude msg 568, Item 1): booking episodes
    // record under the leader code only, so a guest's own record never
    // holds them. A guest's poll list fans out by trip -- own record
    // plus the trip's booking episodes from the leader's record (one
    // recorded episode, presented per role; push stays leader-only).
    // Guest booking bodies carry the coordination line, applied here
    // at read time; the recorded episode is never rewritten.
    let pollEpisodes = episodes;
    if (entry.role === 'guest') {
      const leaderCode = Object.keys(registry).find(c => registry[c] && registry[c].tripId === entry.tripId && registry[c].role === 'admin');
      if (leaderCode && leaderCode !== code) {
        const leaderEps = await readEpisodesForPoll(leaderCode);
        pollEpisodes = bookingEpisodesForGuest(episodes, leaderEps);
      }
      for (const ep of pollEpisodes) { if (ep.class === 'booking') ep.body = guestCoordinationBody(ep.body); }
    }

    // Booking done flags (Claude msg 118): "I made my reservation" is
    // a fact about the TRIP, stored per tripId (api/push-episodes.js),
    // so it merges here -- keyed by the resolved trip, it reaches both
    // the leader's and the guest's poll on this existing read, and a
    // device that has never seen the episode learns it is done before
    // ever presenting it.
    if (pollEpisodes.length) {
      const bookingDone = await readBookingDone(entry.tripId);
      for (const ep of pollEpisodes) { if (bookingDone[ep.episodeId]) ep.done = true; }
    }

    return res.status(200).json({
      valid: true,
      role: entry.role,
      tripId: entry.tripId,
      status: entry.status,
      expires: entry.expires,
      // The leader's own response carries the pair's guest code (the Share
      // card reads it from here / from TRIP_CONFIG.guestCode). A guest
      // code's response never names the leader code.
      guestCode: entry.role === 'admin' ? (entry.guestCode || null) : null,
      hasTrip,
      tripData: hasTrip ? tripData : null,
      episodes: pollEpisodes
    });
  }

  // POST: save trip data for a code (requires admin key OR an active owner code)
  if (req.method === 'POST') {
    const sentKey = (req.headers['x-admin-key'] || '').toLowerCase();
    const isAdmin = sentKey === ADMIN_KEY && ADMIN_KEY !== '';

    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

      // Onboarding draft write (Oct 7, 2026): POST { action: 'save_draft',
      // code, draft }. Writes ONLY the draft namespace -- never the live
      // trip blob, never the registry. Auth mirrors the trip save exactly
      // (admin key, or an active unexpired role-admin code). A null draft
      // is a tombstone: it clears the draft without deleting the blob.
      // Routing accepts BOTH signals (integration fix, Oct 7, 2026): the
      // body action above, AND the shipped onboarding client's mirror
      // shape -- POST /api/trip?draft=1 with { code, tripCode, draft } and
      // no tripData (pretrip.html ptMirrorDraft). The client's POST fell
      // through to the trip-save path and 400'd before this adapter, so
      // the server mirror never landed. Auth, validation, storage and
      // response below are identical for either signal.
      // HARDENED (Oct 7, 2026, Claude follow-up on the seam fix): the
      // !tripData precondition now guards the WHOLE branch, on BOTH
      // signals. It started on the query arm only, which left the
      // action arm able to consume a body carrying a full trip
      // payload: the save was silently dropped -- and with no draft
      // field present, the same request silently TOMBSTONED the
      // guest's existing server draft. A body carrying tripData is a
      // trip save, full stop; the save path below (with its merge
      // guard) is the only code that may consume one. Structural note:
      // this branch's ONLY write is writeDraftBlob -> draftKey(), a
      // key confined to the drafts namespace (under the salted prefix
      // when the salt is set) by construction (the
      // code is regex-validated to a single path segment, so it can
      // never address twize/trip_<id>.json), meaning no draft write
      // can land on a trip blob even before this guard is consulted.
      // Loud logging (same follow-up): every exit from this branch
      // logs exactly one [trip-draft] line -- a mirror failure masked
      // by the client's local autosave must never be silent again.
      const _isDraftWrite = body && !body.tripData && (body.action === 'save_draft' ||
        (req.query && req.query.draft === '1' && body.draft !== undefined));
      if (_isDraftWrite) {
        const _rawCode = typeof body.code === 'string' ? body.code : (typeof body.tripCode === 'string' ? body.tripCode : '');
        const dcode = _rawCode.trim();
        if (!dcode || !/^[A-Za-z0-9_-]{3,64}$/.test(dcode)) {
          console.log('[trip-draft] rejected code=' + safeCodeForLog(_rawCode) + ' reason=invalid-code');
          return res.status(400).json({ error: 'Invalid code' });
        }
        const registry = await readRegistry();
        const entry = registry[dcode];
        if (!entry) {
          console.log('[trip-draft] rejected code=' + dcode + ' reason=code-not-found');
          return res.status(404).json({ error: 'Code not found' });
        }
        if (!isAdmin) {
          if (entry.status !== 'active') {
            console.log('[trip-draft] rejected code=' + dcode + ' reason=code-inactive');
            return res.status(403).json({ error: 'Code inactive' });
          }
          if (entry.expires) {
            const expDate = new Date(entry.expires + 'T23:59:59Z');
            if (expDate < new Date()) {
              console.log('[trip-draft] rejected code=' + dcode + ' reason=code-expired');
              return res.status(403).json({ error: 'Code expired' });
            }
          }
          if (entry.role !== 'admin') {
            console.log('[trip-draft] rejected code=' + dcode + ' reason=role-not-admin');
            return res.status(403).json({ error: 'Not authorized to write drafts for this trip' });
          }
        }
        const payload = { code: dcode, draft: (body.draft === undefined ? null : body.draft), updatedAt: new Date().toISOString() };
        const _payloadBytes = JSON.stringify(payload).length;
        if (_payloadBytes > 262144) {
          console.log('[trip-draft] rejected code=' + dcode + ' reason=draft-too-large bytes=' + _payloadBytes);
          return res.status(413).json({ error: 'Draft too large' });
        }
        try {
          await writeDraftBlob(dcode, payload);
        } catch (e) {
          console.error('[trip-draft] failed code=' + dcode + ' reason=write-error');
          throw e; // the outer catch responds, exactly as it did before
        }
        console.log('[trip-draft] saved code=' + dcode + ' bytes=' + _payloadBytes);
        return res.status(200).json({ ok: true, draft: true, updatedAt: payload.updatedAt });
      }

      const { code, tripData } = body;
      if (!code || !tripData) return res.status(400).json({ error: 'Missing code or tripData' });

      const registry = await readRegistry();
      const entry = registry[code];
      if (!entry) return res.status(404).json({ error: 'Code not found' });
      if (!isAdmin) {
        if (entry.status !== 'active') {
          return res.status(403).json({ error: 'Code inactive' });
        }
        if (entry.expires) {
          const expDate = new Date(entry.expires + 'T23:59:59Z');
          if (expDate < new Date()) {
            return res.status(403).json({ error: 'Code expired' });
          }
        }
        if (entry.role !== 'admin') {
          return res.status(403).json({ error: 'Not authorized to write this trip' });
        }
      }

      // Code-pair issuance (restoration step i): new trips are paired at
      // registration (init_registry); a pre-pair legacy trip is BACKFILLED
      // here, on the leader's own save -- the one product write path that
      // already rewrites this trip's blob, so pairing rides a write the
      // leader owns (registry write + the guestCode stamp below, atomically
      // with the save). Pairing is deliberately NOT done on reads or draft
      // writes: reads stay pure, and draft writes must touch ONLY the
      // draft namespace (the seam discipline the draft/guard suites lock).
      if (entry.role === 'admin') {
        await ensureGuestPair(registry, code);
      }
      // Plan-changed (step iv): capture the pre-save stored blob and the
      // originating device's push token (the client sends its stashed
      // token with the write; older clients send none, which at notify
      // time means no exclusion). The stored snapshot is what the
      // material-change diff below compares the final, post-merge-guard
      // schedule against. The scheduleVersion stamp itself moved below
      // the merge guard: the version now moves ONLY on a material
      // schedule change (see the stamp block there).
      const _pcOriginToken = safeDeviceToken(body && body.deviceToken);
      let _pcStored = null;
      try { _pcStored = await readTripBlob(entry.tripId); } catch (e) { _pcStored = null; }
      if (tripData && tripData.tripConfig) {
        if (entry.guestCode && !tripData.tripConfig.guestCode) {
          tripData.tripConfig.guestCode = entry.guestCode;
        }
      }
      // ANCHOR RECORD CARRY-FORWARD + NULL-DAY PARTITION (anchor fix
      // lane part 6, Nov 4, 2026 -- Claude's anchor-lane ruling closing
      // the hole part 2's seam left, and its flag 5). Part 2 keyed the
      // seam's expectations on the INCOMING config's records, so a
      // write that lost an anchor RECORD and its card together passed,
      // and any general save could silently delete booking records it
      // knew nothing about (the pretrip trace, Q3: every writer
      // funnels through this seam in the same body shape, and no
      // writer could be told apart). The closure:
      // (1) A write that IS a record action declares the record
      //     class(es) it is authoritative for in the top-level body
      //     field `anchorRecordActions` -- chosen over a tripConfig
      //     field because this handler already reads body-level fields
      //     (deviceToken, action) and the marker must never persist
      //     into the stored config. The app.html record layer's
      //     saveHeldReturns declares ['heldReturns'] (confirm, change
      //     and remove all funnel through it); pretrip's two saves
      //     declare ['reservations'] (the Dining slide is the
      //     reservations editor; part 5 made pretrip a preserver of
      //     the other two classes, which stay undeclared there).
      //     Record classes: 'heldReturns'; 'reservations' (the flat
      //     tripConfig.reservations mirror AND the structured
      //     tripConfig.dining.reservations rows, ONE class);
      //     'vipWindow'.
      // (2) For every class a write does NOT declare, the persisted
      //     config carries the STORED records forward: the write's
      //     version of that class is not consulted for record
      //     existence, so no unmarked write can shrink an anchor
      //     record set. Declared classes, and classes the stored
      //     config holds no records for, take the write's version as
      //     sent -- a genuine record action (including a removal)
      //     works exactly as the guest performed it, and a first save
      //     (no stored blob) makes this a no-op.
      // (3) The anchor verify below then judges each written day
      //     against the records that will actually be stored after
      //     this write -- this block mutates the same tripData object
      //     the write persists, before the verify reads it.
      // (4) NULL-DAY PARTITION (flag 5): a stored reservation record
      //     with a readable time but NO day (legacy flat shapes only --
      //     the shipped Dining slide always writes a day; pretrip
      //     trace Q4 confirms structured rows shipped) is filtered out
      //     of the config the verify judges (_avJudgeTc) and collected
      //     in _avNeedsDay, surfaced by name in the save response's
      //     surfacing channel as needing a day. It creates no
      //     expectation on any day and can never cause a refusal. The
      //     stored record itself is NOT edited -- the partition judges
      //     a copy; the guest repairs the record through the editor.
      //     The generation call site is deliberately NOT partitioned:
      //     its per-day context strings carry day:null by design.
      // Best-effort posture matches the guards around this block: a
      // failure inside it logs and the save proceeds on the write as
      // sent, judged by the part-2 verify as before.
      const _rcDeclared = new Set((body && Array.isArray(body.anchorRecordActions) ? body.anchorRecordActions : []).filter(c => c === 'heldReturns' || c === 'reservations' || c === 'vipWindow'));
      let _avNeedsDay = [];
      let _avJudgeTc = null;
      try {
        const _rcTc = tripData && tripData.tripConfig;
        const _rcStored = _pcStored && _pcStored.tripConfig;
        if (_rcTc) {
          if (_rcStored) {
            const _rcCarried = [];
            // heldReturns: one field.
            if (!_rcDeclared.has('heldReturns') && Array.isArray(_rcStored.heldReturns) && _rcStored.heldReturns.length) {
              if (JSON.stringify(_rcTc.heldReturns || null) !== JSON.stringify(_rcStored.heldReturns)) _rcCarried.push('heldReturns');
              _rcTc.heldReturns = _rcStored.heldReturns;
            }
            // reservations: ONE class over two encodings.
            const _rcStoredResv = (Array.isArray(_rcStored.reservations) && _rcStored.reservations.length > 0) ||
              (_rcStored.dining && Array.isArray(_rcStored.dining.reservations) && _rcStored.dining.reservations.length > 0);
            if (!_rcDeclared.has('reservations') && _rcStoredResv) {
              const _rcResvShape = (tc) => JSON.stringify([tc.reservations || null, (tc.dining && tc.dining.reservations) || null]);
              const _rcBefore = _rcResvShape(_rcTc);
              if (Object.prototype.hasOwnProperty.call(_rcStored, 'reservations')) _rcTc.reservations = _rcStored.reservations;
              else delete _rcTc.reservations;
              if (_rcStored.dining && Object.prototype.hasOwnProperty.call(_rcStored.dining, 'reservations')) {
                if (!_rcTc.dining || typeof _rcTc.dining !== 'object') _rcTc.dining = {};
                _rcTc.dining.reservations = _rcStored.dining.reservations;
              } else if (_rcTc.dining && typeof _rcTc.dining === 'object') {
                delete _rcTc.dining.reservations;
              }
              if (_rcResvShape(_rcTc) !== _rcBefore) _rcCarried.push('reservations');
            }
            // vipWindow: one field (a stored config may carry the
            // tour window here; per-day days[].isVip is rebuilt by
            // its writers and is not a record field).
            if (!_rcDeclared.has('vipWindow') && _rcStored.vipWindow !== undefined && _rcStored.vipWindow !== null) {
              if (JSON.stringify(_rcTc.vipWindow || null) !== JSON.stringify(_rcStored.vipWindow)) _rcCarried.push('vipWindow');
              _rcTc.vipWindow = _rcStored.vipWindow;
            }
            if (_rcCarried.length) console.log('[trip-anchor] trip ' + entry.tripId + ': carried stored anchor record(s) forward over an unmarked write: ' + _rcCarried.join(', '));
          }
          // Null-day partition, on the post-carry-forward record set.
          const _ndFlat = [], _ndDining = [], _ndSeen = new Set();
          const _ndSplit = (arr, out) => {
            for (const _rec of (Array.isArray(arr) ? arr : [])) {
              const _pr = parseReservationEntry(_rec);
              if (_pr && _pr.timeMin !== null && _pr.day === null) {
                const _ndKey = _pr.name + '|' + _pr.timeMin;
                if (!_ndSeen.has(_ndKey)) {
                  _ndSeen.add(_ndKey);
                  _avNeedsDay.push({ name: _pr.name, time: _pr.time, detail: 'the ' + _pr.name + ' reservation at ' + _pr.time + ' has no day recorded, so it is not anchored to any day -- give it a day through the trip editor so it can be protected' });
                }
                continue;
              }
              out.push(_rec);
            }
          };
          _ndSplit(_rcTc.reservations, _ndFlat);
          _ndSplit(_rcTc.dining && _rcTc.dining.reservations, _ndDining);
          if (_avNeedsDay.length) {
            _avJudgeTc = Object.assign({}, _rcTc, { reservations: _ndFlat, dining: Object.assign({}, _rcTc.dining || {}, { reservations: _ndDining }) });
            console.warn('[trip-anchor] trip ' + entry.tripId + ': reservation record(s) with no day, surfaced not anchored: ' + _avNeedsDay.map(x => x.name).join(', '));
          }
        }
      } catch (e) { console.warn('[trip-anchor] record carry-forward failed (save proceeds on the write as sent):', e.message); }
      // Anchor verify (further below, after the guards): which days this
      // write actually carries, captured BEFORE the merge guard runs. A
      // day the write does not carry -- or carries empty, for the guard
      // to rescue from the stored day -- is not this write's day to be
      // judged on; the verify judges only the days being written.
      const _avInDays = (tripData && tripData.tripConfig && tripData.tripConfig.schedule && Array.isArray(tripData.tripConfig.schedule.days)) ? tripData.tripConfig.schedule.days : [];
      const _avJudge = _avInDays.map(d => !!(d && Array.isArray(d.items) && d.items.length));
      // NO save-time schedule rewriting. Generation validates its own output
      // (the scaffold path has its verify layer; the legacy path validates inside
      // /api/generateschedule). The legacy validateSchedule pass that used to run
      // here silently mangled scaffold schedules on every save -- it deleted the
      // return-hop rides (its park model has no hop-back segment), inserted
      // 'Explore + Recharge'/'Restroom Break' filler cards, and degraded
      // late-trip ride cards into generic tips. A save must store exactly what
      // the client generated. (Removed Oct 4, 2026.)
      // Merge guard (Oct 6, 2026): a client save that carries no schedule
      // (settings edits, older app builds, a load race) must never erase a
      // schedule already stored for this trip. If the incoming tripConfig
      // has no schedule days but the stored blob does, carry the stored
      // schedule forward. An incoming schedule always wins.
      try {
        const _inDays = tripData && tripData.tripConfig && tripData.tripConfig.schedule && tripData.tripConfig.schedule.days;
        const _needsGuard = !Array.isArray(_inDays) || !_inDays.length || _inDays.some(d => !d || !d.items || !d.items.length);
        if (_needsGuard) {
          const _stored = await readTripBlob(entry.tripId);
          const _stDays = _stored && _stored.tripConfig && _stored.tripConfig.schedule && _stored.tripConfig.schedule.days;
          if (Array.isArray(_stDays) && _stDays.some(d => d && d.items && d.items.length)) {
            if (!Array.isArray(_inDays) || !_inDays.some(d => d && d.items && d.items.length)) {
              // No usable schedule incoming at all: keep the stored one wholesale.
              tripData.tripConfig.schedule = _stored.tripConfig.schedule;
              console.log('[trip-guard] schedule-less save for trip ' + entry.tripId + ': kept stored schedule (' + _stDays.length + ' days)');
            } else {
              // Per-day guard (Oct 6, 2026, build-7 incident): an incoming day
              // with zero items must never erase a stored day that has items.
              // A client save once serialized an empty Day 1 over a freshly
              // generated plan while Days 2-3 were fine, and the old
              // all-or-nothing guard let it through because SOME day had items.
              const _rescued = [];
              for (let _di = 0; _di < _inDays.length; _di++) {
                const _id = _inDays[_di], _sd = _stDays[_di];
                if ((!_id || !_id.items || !_id.items.length) && _sd && _sd.items && _sd.items.length) {
                  _inDays[_di] = _sd;
                  _rescued.push(_di + 1);
                }
              }
              if (_rescued.length) console.log('[trip-guard] trip ' + entry.tripId + ': carried forward stored day(s) ' + _rescued.join(', ') + ' (incoming day was empty)');
            }
          }
        }
      } catch (e) { /* best-effort: never block a save */ }
      // Day-field preservation (Oct 23, 2026 -- Claude ruling on the LL
      // stamp strip, item 12): the merge guard above rescues whole days,
      // but a save that rebuilds each day as {park, items} only (the
      // client's pushSchedule, and any future partial-shape save) still
      // erases the day-level generation state the stored day carries --
      // generatedWith (the stamp the push monitor arms on), llSequence
      // (the booking order), finalPark (onboarding's hop record), and
      // the legacy date/isoDate day identity the monitor's today-match
      // falls back to. An Oct 22 Rework Accept did exactly that and
      // silently disarmed the next morning's game-plan push. The guard
      // lives HERE, at the one persistence seam, so no client save
      // shape can bypass it: for each incoming day, a preserved field
      // absent on the incoming day but present on the stored day is
      // merged from the stored day. Incoming values always win.
      // llSequence carries one exception: when the incoming day bears
      // a FRESH generatedWith stamp, this save regenerated the day and
      // the sequence's presence or absence is that generation's truth
      // -- an absent llSequence under a fresh stamp is a deliberate
      // removal (an LL-off regeneration posts the stamp with no order)
      // and the stored order must not be resurrected.
      try {
        const _pdInDays = tripData && tripData.tripConfig && tripData.tripConfig.schedule && tripData.tripConfig.schedule.days;
        const _pdStDays = _pcStored && _pcStored.tripConfig && _pcStored.tripConfig.schedule && _pcStored.tripConfig.schedule.days;
        if (Array.isArray(_pdInDays) && Array.isArray(_pdStDays)) {
          const _pdFields = ['generatedWith', 'finalPark', 'date', 'isoDate'];
          const _pdTouched = [];
          for (let _pdi = 0; _pdi < _pdInDays.length; _pdi++) {
            const _in = _pdInDays[_pdi], _st = _pdStDays[_pdi];
            if (!_in || typeof _in !== 'object' || !_st) continue;
            const _freshStamp = _in.generatedWith !== undefined;
            const _got = [];
            for (const _f of _pdFields) {
              if (_in[_f] === undefined && _st[_f] !== undefined) { _in[_f] = _st[_f]; _got.push(_f); }
            }
            if (_in.llSequence === undefined && _st.llSequence !== undefined && !_freshStamp) {
              _in.llSequence = _st.llSequence; _got.push('llSequence');
            }
            if (_got.length) _pdTouched.push('day ' + (_pdi + 1) + ': ' + _got.join(', '));
          }
          if (_pdTouched.length) console.log('[trip-preserve] trip ' + entry.tripId + ': carried day field(s) forward -- ' + _pdTouched.join('; '));
        }
      } catch (e) { /* best-effort: never block a save */ }
      // ANCHOR VERIFY (anchor fix lane part 2, Nov 4, 2026 -- Claude
      // msg 205 section 2, call site 3): the shared verifyAnchorDay
      // check runs here, at the one persistence seam every writer
      // funnels through. This is a CHECK, not a rewrite -- the
      // distinction the note above draws for validateSchedule: the seam
      // still stores exactly what the client sent, or stores NOTHING
      // for this write; it never edits a schedule into compliance. A
      // day being written that drops or moves an anchor whose record
      // exists in the INCOMING tripConfig (a confirmed reservation, a
      // booked Lightning Lane return, the VIP window) refuses the whole
      // write with the anchor(s) named. The expectation is keyed on the
      // incoming records, so a legitimate removal still works: when the
      // write itself removes or updates the anchor's record (the guest
      // used the record's own Change/Remove controls), the day is no
      // longer expected to contain it. Only days the write carries with
      // items are judged (captured in _avJudge before the merge guard),
      // against the final post-guard content of those days -- a
      // schedule-less save and a guard-rescued empty day are never
      // refused here. A failure INSIDE the check itself never blocks a
      // save (fail-open, like the generation call site): the violations
      // path is the refusal; a checker defect must not brick the seam.
      // The fail-open is LOUD (part 8): the catch logs the exception
      // with console.error -- silent failure would turn the guarantee
      // off with no sign.
      // PART 6 AMENDMENT (Nov 4, 2026): the records judged here are
      // the POST-WRITE set -- the incoming config after the record
      // carry-forward above -- not the write's records as sent, and
      // null-day reservation records are partitioned out of the judged
      // config (_avJudgeTc) and surfaced instead of expected. A
      // legitimate removal now keys on the write DECLARING the class
      // (anchorRecordActions), not merely on omitting the record.
      let _scacheShared = null;
      try {
        const _avTc = tripData && tripData.tripConfig;
        const _avDays = _avTc && _avTc.schedule && Array.isArray(_avTc.schedule.days) ? _avTc.schedule.days : null;
        if (_avTc && _avDays && _avJudge.some(Boolean)) {
          const _avHasRecords = (Array.isArray(_avTc.heldReturns) && _avTc.heldReturns.length > 0) ||
            (Array.isArray(_avTc.reservations) && _avTc.reservations.length > 0) ||
            (_avTc.dining && Array.isArray(_avTc.dining.reservations) && _avTc.dining.reservations.length > 0) ||
            (Array.isArray(_avTc.days) && _avTc.days.some(d => d && d.isVip));
          if (_avHasRecords) {
            // The CATALOG only matters when ride/dining records exist
            // (the VIP leg resolves from the config alone); read the
            // surfacing cache once and share it with the surfacing
            // computation below.
            const _avNeedsCatalog = (Array.isArray(_avTc.heldReturns) && _avTc.heldReturns.length > 0) ||
              (Array.isArray(_avTc.reservations) && _avTc.reservations.length > 0) ||
              (_avTc.dining && Array.isArray(_avTc.dining.reservations) && _avTc.dining.reservations.length > 0);
            let _avCatalog = {}, _avVenues = [];
            if (_avNeedsCatalog) {
              _scacheShared = await readSurfacingCache();
              _avCatalog = buildCatalogIndex(_scacheShared.CATALOG);
              _avVenues = correctVenueServices(parseCatalogVenues(_scacheShared.CATALOG));
            }
            const _avSkip = [...((_avTc.ridePreferences && _avTc.ridePreferences.skip) || []), ...(_avTc.avoidWater === true ? ["Tiana's Bayou Adventure", 'Grizzly River Run'] : [])];
            const _avCatalogNames = Object.values(_avCatalog).map(e => e && e.name).filter(Boolean);
            const _avViolations = [];
            for (let _di = 0; _di < _avDays.length; _di++) {
              if (!_avJudge[_di]) continue;
              const _avDay = _avDays[_di];
              if (!_avDay || !Array.isArray(_avDay.items)) continue;
              const _avCfgDay = (Array.isArray(_avTc.days) && _avTc.days[_di]) || {};
              const _avDate = _avCfgDay.date || _avDay.isoDate || _avDay.date || '';
              const _avClosed = _scacheShared ? [...new Set([...closedNamesForDate(_scacheShared.CLOSURES, _avDate), ...closedNamesFromProse(_scacheShared.CURRENT_CLOSURES, _avDate, _avCatalogNames)])] : [];
              const _avClosedV = _scacheShared ? closedNamesForDate(_scacheShared.DINING_CLOSURES, _avDate) : [];
              const _avParks = [...new Set([_avDay.park, _avDay.finalPark, _avCfgDay.park, _avCfgDay.startPark].filter(Boolean))];
              const _avRes = verifyAnchorDay(_avDay.items, _avJudgeTc || _avTc, { dayIndex: _di, catalog: _avCatalog, venues: _avVenues, closedNames: _avClosed, bannedNames: _avSkip, closedVenueNames: _avClosedV, dayParks: _avParks });
              for (const _avV of _avRes.violations) _avViolations.push(Object.assign({ day: _di + 1 }, _avV));
            }
            if (_avViolations.length) {
              console.warn('[trip-anchor] refused save for trip ' + entry.tripId + ': ' + JSON.stringify(_avViolations.map(v => 'day' + v.day + ':' + v.kind + ':' + v.name)));
              return res.status(400).json({ error: 'This save would drop or move a locked booking (' + _avViolations.map(v => v.name + ' on day ' + v.day).join('; ') + '), so your trip was not changed. To remove a booking, remove it through its booking controls instead of editing the day.', code: 'ANCHOR_VIOLATION', anchorConflicts: _avViolations });
            }
          }
        }
      } catch (e) { console.error('[trip-anchor] anchor verify failed (save seam; save proceeds unverified):', e); }
      // Plan-changed version stamp (step iv): computed against the FINAL
      // schedule (post merge-guard -- exactly what is about to be
      // stored). The version moves ONLY when a day's card sequence
      // materially changed (membership, order, or times --
      // diffScheduleDays in api/plan-changed.js), and it is monotonic:
      // max(now, stored + 1). A save that leaves the schedule untouched
      // (settings-only edits, an identical regeneration, a
      // non-reflowing write, Optimize-then-Keep-current) keeps the
      // stored version: no bump, and below, no push. The stamped value
      // is the version the plan-changed payload carries and the one
      // clients record as applied through the blob poll -- the client's
      // foreground suppression compares the two.
      let _pcNotify = null;
      try {
        const _pcStoredTc = (_pcStored && _pcStored.tripConfig) || null;
        const _pcStoredVersion = _pcStoredTc ? (parseInt(_pcStoredTc.scheduleVersion, 10) || 0) : 0;
        const _pcStoredDays = _pcStoredTc && _pcStoredTc.schedule && _pcStoredTc.schedule.days;
        const _pcFinalDays = tripData && tripData.tripConfig && tripData.tripConfig.schedule && tripData.tripConfig.schedule.days;
        const _pcDiff = diffScheduleDays(_pcStoredDays, _pcFinalDays);
        let _pcVersion;
        if (_pcDiff.changed) _pcVersion = Math.max(Date.now(), _pcStoredVersion + 1);
        else _pcVersion = _pcStoredVersion > 0 ? _pcStoredVersion : Date.now();
        if (tripData && tripData.tripConfig) tripData.tripConfig.scheduleVersion = String(_pcVersion);
        // Notify only when a schedule someone could already be looking
        // at changed: a first schedule landing on a stored trip (or a
        // brand-new trip) stamps its version but sends nothing.
        const _pcStoredHadSchedule = Array.isArray(_pcStoredDays) && _pcStoredDays.some(d => d && Array.isArray(d.items) && d.items.length);
        if (_pcDiff.changed && _pcStoredHadSchedule) {
          _pcNotify = { version: _pcVersion, changedDays: _pcDiff.changedDays };
        }
      } catch (e) { /* best-effort: versioning must never block a save */ }
      // Save to shared trip blob
      await writeTripBlob(entry.tripId, tripData);
      const _blobBodyLen = JSON.stringify(tripData).length;
      console.log('[ptFinish] trip blob write status: 200, bytes written: ' + _blobBodyLen + ', tripId: ' + entry.tripId);

      // Plan-changed notify (step iv): after the write lands, record the
      // material change -- notePlanChange sends immediately or queues
      // behind the per-trip debounce window (api/plan-changed.js).
      // Failure-isolated: a notify failure never affects the save.
      if (_pcNotify) {
        try {
          const _pcRes = await notePlanChange({ tripId: entry.tripId, presentedCode: code, version: _pcNotify.version, changedDays: _pcNotify.changedDays, originToken: _pcOriginToken });
          console.log('[plan-changed] trip ' + entry.tripId + ' v' + _pcNotify.version + ' days ' + _pcNotify.changedDays.join(',') + ' -> ' + JSON.stringify(_pcRes));
        } catch (e) { console.warn('[plan-changed] notify failed (save unaffected)', e && e.message); }
      }

      // Trip-level must-do surfacing (Oct 7, 2026): computed ONCE, here at
      // the save seam, against the schedule exactly as stored (post
      // merge-guard) -- the one place the complete trip is visible.
      // tripUnplacedMustDos = must-dos placed on no day of the saved
      // schedule (minus closed-all-dates and banned); closedMustDos =
      // must-dos closed on every date of the trip. Clients render these
      // response fields as the end-of-build summary and must NOT union the
      // per-day unplacedMustDos diagnostic (it over-reports by design).
      // Best-effort: a surfacing failure never affects the save.
      let _surfFields = null;
      try {
        const _stc = tripData && tripData.tripConfig;
        const _sdays = _stc && _stc.schedule && _stc.schedule.days;
        if (Array.isArray(_sdays) && _sdays.some(d => d && Array.isArray(d.items) && d.items.length)) {
          const _scache = _scacheShared || await readSurfacingCache();
          const _surf = computeTripSurfacing(_stc, {
            catalog: buildCatalogIndex(_scache.CATALOG),
            closures: _scache.CLOSURES,
            currentClosures: _scache.CURRENT_CLOSURES
          });
          if (_surf) {
            // tripInsights (Items 3+4, Oct 7, 2026): the per-trip insights
            // channel -- hop-window starvation and reservation-not-seated
            // explanations, computed by computeTripSurfacing from the stored
            // trip. Data only this pass; client rendering is a follow-up.
            _surfFields = { tripUnplacedMustDos: _surf.tripUnplacedMustDos, closedMustDos: _surf.closedMustDos, tripInsights: Array.isArray(_surf.insights) ? _surf.insights : [] };
            if (_surf.tripUnplacedMustDos.length || _surf.closedMustDos.length) {
              console.log('[trip] surfacing trip ' + entry.tripId + ': couldnt-fit=[' + _surf.tripUnplacedMustDos.join(', ') + '] closed-all-dates=[' + _surf.closedMustDos.join(', ') + ']');
            }
            if (_surfFields.tripInsights.length) {
              console.log('[trip] insights trip ' + entry.tripId + ': ' + JSON.stringify(_surfFields.tripInsights.map(i => i.type + ':' + (i.park || i.name || ''))));
            }
          }
          // Prose forward-reference reconciliation (Oct 7, 2026 -- Claude's
          // package-2 ruling): the per-day prose tripwire in generation
          // cannot see a note that names a venue seated on a LATER day
          // (Day 1 prose previewing Day 2's venue). This save seam is the
          // one place the complete trip exists exactly as stored, so the
          // whole-trip reconciliation runs here, beside the surfacing
          // above: scanTripProseForwardFlags re-runs the shipped per-day
          // scanner against the complete trip venue set and reports only
          // the forward references the per-day pass could not flag.
          // Response-only surface (proseVenueFlagsForward); the stored
          // blob is never modified by it. FLAGS ONLY -- never rewrites a
          // note, never blocks the save. Failure-isolated like the rest of
          // this block: its own try/catch, and the scanner itself is
          // fail-open.
          try {
            const _fwd = scanTripProseForwardFlags(_sdays, { venues: correctVenueServices(parseCatalogVenues(_scache.CATALOG)) });
            _surfFields = Object.assign({}, _surfFields || {}, { proseVenueFlagsForward: _fwd });
            if (_fwd.length) {
              console.log('[trip] prose-forward trip ' + entry.tripId + ': ' + JSON.stringify(_fwd.map(f => 'day' + f.day + ':' + f.venue + '->day' + f.seatedDay)));
            }
          } catch (e) { console.warn('[trip] prose-forward scan failed (save unaffected):', e.message); }
        }
      } catch (e) { console.warn('[trip] surfacing computation failed (save unaffected):', e.message); }

      return res.status(200).json(Object.assign({ ok: true, tripId: entry.tripId }, _surfFields || {}, _avNeedsDay.length ? { anchorRecordsNeedingDay: _avNeedsDay } : {}));
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }

  // PUT: admin registry management (seed codes, update registry, delete blobs)
  if (req.method === 'PUT') {
    const sentKey = (req.headers['x-admin-key'] || '').toLowerCase();
    if (sentKey !== ADMIN_KEY) return res.status(403).json({ error: 'Unauthorized' });

    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

      if (body.action === 'init_registry') {
        // Initialize or merge registry entries. Code-pair issuance
        // (restoration step i): every leader entry merged here is paired
        // in the SAME write -- a trip is a pair of codes from birth, so a
        // guest can resolve read-only to the trip before onboarding even
        // starts. (Re-merging a leader entry re-syncs its guest entry.)
        // The merge runs through the registry guard (updateRegistry):
        // it is applied to a fresh read and written conditionally, so
        // a failed read can no longer be merged into {} and written
        // back over the real registry, and a concurrent registration
        // can no longer be silently dropped. A guard rejection lands
        // in the PUT catch below -- the request fails, nothing writes.
        const entries = body.entries || {};
        let pairs = {};
        const { data: registry } = await updateRegistry((reg) => {
          pairs = {};
          Object.assign(reg, entries);
          for (const c of Object.keys(entries)) {
            if (reg[c] && reg[c].role === 'admin') {
              const g = mintGuestPair(reg, c);
              if (g) pairs[c] = g;
            }
          }
          return reg;
        });
        return res.status(200).json({ ok: true, codes: Object.keys(registry), pairs });
      }

      if (body.action === 'seed_trip') {
        // Seed a trip's data blob directly. If a leader entry owns this
        // tripId, the blob is born carrying the pair's guest code (same
        // issuance stamp as the POST save path).
        const { tripId, tripData } = body;
        if (!tripId || tripData === undefined) return res.status(400).json({ error: 'Missing tripId or tripData' });
        try {
          const registry = await readRegistry();
          const leaderCode = Object.keys(registry).find(c => registry[c] && registry[c].tripId === tripId && registry[c].role === 'admin');
          if (leaderCode) {
            const g = await ensureGuestPair(registry, leaderCode);
            if (g && tripData && tripData.tripConfig && !tripData.tripConfig.guestCode) {
              tripData.tripConfig.guestCode = g;
            }
          }
        } catch (e) { /* best-effort: seeding must not fail on pairing */ }
        await writeTripBlob(tripId, tripData);
        return res.status(200).json({ ok: true, tripId });
      }

      if (body.action === 'delete_blob') {
        // C5 narrowed contract: the caller names a TARGET, never a raw blob
        // prefix. The old shape took a caller-supplied blobKey and deleted
        // every blob listed under that prefix string, so a delete aimed at
        // twize/trip_ann also swept trip_anna and trip_annette (prefix
        // sharing), with no family check, cap, or dry run. Targets now
        // resolve server-side to an exact key family — the key itself plus
        // its random-suffix variants, the lib's matchesKey rule — so a
        // delete can only ever reach its own family. dryRun follows the C1
        // pattern: report { listed, matched, count }, delete nothing.
        const dryRun = body.dryRun === true;
        let familyKeys = null;
        let targetLabel = null;
        if (typeof body.tripId === 'string' && body.tripId) {
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(body.tripId)) {
            return res.status(400).json({ error: 'Invalid tripId' });
          }
          // The trip's salted key: the write key and the single read
          // key are the same path (the Set keeps the union literal).
          familyKeys = [...new Set([tripWriteKey(body.tripId), ...tripReadKeys(body.tripId)])];
          targetLabel = 'trip:' + body.tripId;
        } else if (body.target === 'current_schedule') {
          familyKeys = ['twize/current_schedule.json']; // schedule.js SCHEDULE_BLOB_KEY
          targetLabel = 'current_schedule';
        } else {
          return res.status(400).json({ error: 'delete_blob requires { tripId } or { target: "current_schedule" }; caller-supplied blobKey prefixes are no longer accepted' });
        }
        try {
          const listed = [];
          const matched = [];
          for (const key of familyKeys) {
            const { blobs } = await list({ prefix: key, limit: 1000 });
            for (const b of (blobs || [])) {
              listed.push(b.pathname);
              if (matchesKey(b.pathname, key)) matched.push(b);
            }
          }
          if (dryRun) {
            return res.status(200).json({ ok: true, dryRun: true, target: targetLabel, listed: listed.length, matched: matched.map(b => b.pathname), count: matched.length });
          }
          if (matched.length) await del(matched.map(b => b.url));
          console.log('[trip] deleted blob(s):', targetLabel, 'count:', matched.length);
          return res.status(200).json({ ok: true, target: targetLabel, deleted: matched.length, pathnames: matched.map(b => b.pathname) });
        } catch(e) {
          return res.status(500).json({ error: e.message });
        }
      }

      return res.status(400).json({ error: 'Unknown action' });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};

handler.config = { maxDuration: 15 };
