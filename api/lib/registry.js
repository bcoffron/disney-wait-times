// api/lib/registry.js - the guarded read path for the trip registry.
//
// ONE home for the registry read classification, shared by
// api/trip.js (every registry read and the read half of its
// read-modify-write guard) and api/cron-cache.js (the daily sweep's
// registry recovery snapshot). The classification is the guard
// (Claude msg 237 section 2):
//
//   FOUND      the blob at the registry's one salted key was listed,
//              fetched, and parsed as a JSON object.
//   MISSING    no blob exists at the salted key ({ found: false }).
//   UNREADABLE a blob exists but list/fetch/parse failed -- a hard
//              error, thrown as RegistryUnreadableError. An UNREADABLE
//              registry must never be treated as empty: the pre-guard
//              readRegistry() returned {} on ANY failure, and a writer
//              merging into that {} is how registries get clobbered.
//
// The write half of the guard (conditional updateRegistry, the
// MISSING-path creation refusal) stays in api/trip.js; this module
// only reads. The salted key itself is constructed in
// api/lib/salt-paths.js and is never logged or returned beyond the
// caller that asked for it.
import { list } from '@vercel/blob';
import { registryReadKeys } from './salt-paths.js';

export class RegistryUnreadableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryUnreadableError';
  }
}

// Reads the registry at its single salted key. Resolves
// { found, key, data, etag, text }: etag is the blob's current ETag
// and text is the blob's exact stored content (the sweep's snapshot
// copies those bytes verbatim, so a restore is byte-exact). A missing
// blob is MISSING ({ found: false, text: null }); a blob that exists
// but cannot be listed, fetched, or parsed throws
// RegistryUnreadableError.
export async function readRegistryState() {
  const key = registryReadKeys()[0];
  let blobs;
  try {
    ({ blobs } = await list({ prefix: key }));
  } catch (e) {
    throw new RegistryUnreadableError('trip registry list failed: ' + e.message);
  }
  if (!blobs || !blobs.length) {
    return { found: false, key: null, data: {}, etag: null, text: null }; // MISSING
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
  let text;
  try {
    text = await resp.text();
  } catch (e) {
    throw new RegistryUnreadableError('trip registry fetch failed: ' + e.message);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new RegistryUnreadableError('trip registry parse failed: ' + e.message);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RegistryUnreadableError('trip registry content is not a JSON object');
  }
  return { found: true, key, data, etag: blob.etag || null, text };
}
