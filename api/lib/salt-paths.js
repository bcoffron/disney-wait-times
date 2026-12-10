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
// Read order is the salted path first, then the bare (pre-salt) path:
// a reader can therefore still find any data written before the salt
// existed. Writes go ONLY to the salted path.
//
// When the variable is unset, every key is the bare path (the
// pre-hardening layout; local/test behavior, no lockout).
//
// The value is never logged, returned, or written anywhere by this
// module; callers must uphold the same rule for the keys built here.
const SALT = (process.env.BLOB_PATH_SALT || '').trim();

// The salt all writes use.
export const WRITE_SALT = SALT;

// Ordered path segments for reads: the current salt, then '' (the
// bare path). The bare segment is always last.
export function readSegments() {
  const segs = [];
  if (SALT) segs.push(SALT);
  segs.push('');
  return segs;
}

function keyFor(seg, name) {
  return seg ? ('twize/' + seg + '/' + name) : ('twize/' + name);
}

function readKeys(name) {
  return readSegments().map((seg) => keyFor(seg, name));
}

// --- Trip registry ---------------------------------------------------
export function registryReadKeys() {
  return readKeys('trip_registry.json');
}
export function registryWriteKey() {
  return keyFor(WRITE_SALT, 'trip_registry.json');
}

// --- Per-trip blobs --------------------------------------------------
export function tripReadKeys(tripId) {
  return readKeys('trip_' + tripId + '.json');
}
export function tripWriteKey(tripId) {
  return keyFor(WRITE_SALT, 'trip_' + tripId + '.json');
}

// --- Onboarding drafts (prefix form: drafts are listed by prefix) ----
export function draftReadPrefixes() {
  return readSegments().map((seg) => keyFor(seg, 'onboarding-drafts') + '/');
}
export function draftWritePrefix() {
  return keyFor(WRITE_SALT, 'onboarding-drafts') + '/';
}
export function draftWriteKey(code) {
  return draftWritePrefix() + code + '.json';
}

// --- Shared VIP notes record -----------------------------------------
export function notesReadKeys() {
  return readKeys('vipnotes.json');
}
export function notesWriteKey() {
  return keyFor(WRITE_SALT, 'vipnotes.json');
}

// The salt segment a pathname sits under, or null when the pathname is
// not inside any salted namespace this module knows. Used by store
// tooling to classify store objects without ever printing a segment:
// callers compare the returned segment against the ones they derived
// from the environment and report only names and counts.
export function saltedName(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('twize/')) return null;
  const rest = pathname.slice('twize/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const name = rest.slice(slash + 1);
  if (name === 'trip_registry.json' || name === 'vipnotes.json' ||
      /^trip_[^/]+\.json$/.test(name) || name.startsWith('onboarding-drafts/')) {
    return name;
  }
  return null;
}
