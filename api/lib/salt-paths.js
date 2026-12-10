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

// --- Trip registry snapshot ------------------------------------------
// The registry's recovery copy (Dec 10, 2026, Claude msg 243): a
// sibling of the registry itself -- same salted segment, its own name.
// The daily sweep refreshes it from the guarded read (see
// api/lib/registry.js and runSweep in api/cron-cache.js); restoring is
// one copy of this blob's content back to registryWriteKey().
export function registrySnapshotReadKeys() {
  return readKeys('trip_registry.snapshot.json');
}
export function registrySnapshotWriteKey() {
  return keyFor('trip_registry.snapshot.json');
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
