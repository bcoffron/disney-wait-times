// api/lib/salt-paths.js - ONE home for the salted blob-path construction.
//
// Trip-data blobs (the trip registry, per-trip blobs, onboarding drafts
// and the shared VIP notes record) live behind an unguessable path
// segment derived from a server-only secret, so their fixed public URLs
// are not guessable. Everything else in the store (cache sections, push
// subscriptions/devices/state, blog content) is deliberately NOT behind
// the segment and is out of this module's scope.
//
// One environment variable carries the secret:
//   BLOB_PATH_SALT       the current value
//
// There is exactly ONE tier: the current salt's path. Reads list only
// the salted key; writes go only to the salted key. No code path in
// this module constructs a salt-less (bare) key for these namespaces:
// the pre-salt layout is retired, its stored objects are deleted, and
// a salt-less path for trip data is computable by anyone who can read
// the (public) source -- so it must never be buildable again.
//
// FAIL CLOSED: with BLOB_PATH_SALT unset or empty, EVERY key
// construction here throws. A missing salt is a configuration error,
// never a reason to fall back to a guessable path: a writer that
// cannot build the salted key fails its request, and a reader has
// nothing legitimate to read. (Dec 10, 2026, Claude msg 239: the bare
// tier was a fail-open -- one mistaken env edit would have silently
// sent writes to salt-less paths.)
//
// The value is never logged, returned, or written anywhere by this
// module; callers must uphold the same rule for the keys built here.
const SALT = (process.env.BLOB_PATH_SALT || '').trim();

function saltedSegment() {
  if (!SALT) {
    throw new Error('BLOB_PATH_SALT is not configured: refusing to construct a salt-less storage key');
  }
  return SALT;
}

function keyFor(name) {
  return 'twize/' + saltedSegment() + '/' + name;
}

function readKeys(name) {
  return [keyFor(name)];
}

// --- Trip registry ---------------------------------------------------
export function registryReadKeys() {
  return readKeys('trip_registry.json');
}
export function registryWriteKey() {
  return keyFor('trip_registry.json');
}

// --- Trip registry snapshots -----------------------------------------
// The registry's recovery copies (Dec 10, 2026, Claude msg 243; dated
// generations per Claude msg 245): siblings of the registry itself --
// same salted segment, dated names trip_registry.snapshot.<date>.json.
// The daily sweep writes one generation per run day from the guarded
// read (see api/lib/registry.js and runSweep in api/cron-cache.js) and
// keeps the newest 7; restoring is one copy of the newest generation's
// content back to registryWriteKey(). The undated key below is the
// original #188 snapshot: nothing writes it anymore, and its read key
// survives only so the sweep can locate the legacy blob and delete
// it -- a stale single snapshot must not linger as a restore
// candidate.
export function registrySnapshotReadKeys() {
  return readKeys('trip_registry.snapshot.json');
}

const SNAPSHOT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function registrySnapshotWriteKeyForDate(ymd) {
  if (!SNAPSHOT_DATE_RE.test(String(ymd || ''))) {
    throw new Error('registry snapshot date must be YYYY-MM-DD, got: ' + String(ymd));
  }
  return keyFor('trip_registry.snapshot.' + ymd + '.json');
}
export function registrySnapshotReadKeysForDate(ymd) {
  return [registrySnapshotWriteKeyForDate(ymd)];
}
// Listing prefix for the whole snapshot family. NOTE: it also matches
// the legacy undated key ('trip_registry.snapshot.json' begins with
// 'trip_registry.snapshot.'); callers classify entries by name.
export function registrySnapshotFamilyPrefix() {
  return keyFor('trip_registry.snapshot.');
}

// --- Per-trip blobs --------------------------------------------------
export function tripReadKeys(tripId) {
  return readKeys('trip_' + tripId + '.json');
}
export function tripWriteKey(tripId) {
  return keyFor('trip_' + tripId + '.json');
}

// --- Onboarding drafts (prefix form: drafts are listed by prefix) ----
export function draftReadPrefixes() {
  return [keyFor('onboarding-drafts') + '/'];
}
export function draftWritePrefix() {
  return keyFor('onboarding-drafts') + '/';
}
export function draftWriteKey(code) {
  return draftWritePrefix() + code + '.json';
}

// --- Shared VIP notes record -----------------------------------------
export function notesReadKeys() {
  return readKeys('vipnotes.json');
}
export function notesWriteKey() {
  return keyFor('vipnotes.json');
}
