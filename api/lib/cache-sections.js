// api/lib/cache-sections.js
// The ONE shared accessor for served cache sections (Claude msg 290,
// ruling on msg 287 — the served-shape audit). Every read of a section
// out of a served cache object routes through here, so the served shape
// is encoded in exactly one place on the server. The two client pages
// (app.html, pretrip.html) cannot import this module — they carry the
// accessor as mirrored inline code (getServedSection / ptServedSection),
// pinned to this module's behavior by test/cache-served-shape.test.mjs.
//
// THE SERVED SHAPES (audit: tpcp-cache-watch/served-shape-audit.md):
// - A stored sectioned blob file is {data: <envelope>, ts} where the
//   envelope is {built_at, sections: {NAME: value}, section_meta, ...}.
//   cron-cache's blobStore writes that wrapper; readers of the raw file
//   therefore find sections at <file>.data.sections.
// - GET /api/cache returns {hit, data, ts} where data is the envelope
//   itself for sectioned keys (see cacheResponseData below — the exact
//   shaping api/cache.js performs). A client holding the response's data
//   finds sections at data.sections — NEVER at data.<NAME>.
// - Legacy keys store {data: <content>, ts}; their content is not
//   sectioned and these helpers return null/undefined for it.
//
// Why this module exists: app.html's reroute return hint read
// stableCacheCtx.WAIT_PATTERNS (top level) from the day it was written
// (May 29, 2026) — a path that never existed in the served shape — and
// the lookup silently resolved to undefined for seven months. An
// exported accessor in api/cache.js (getCacheSection) existed the whole
// time and had zero callers. Routing every read through one accessor,
// and testing that accessor against the server's own response code, is
// the structural fix: a future shape change breaks the test, not a
// feature nobody notices missing.

// The sections map of a served cache object, or null when the value
// carries none. Accepts the envelope ({sections, ...}), the stored blob
// file ({data: <envelope>, ts}), or null/garbage.
export function servedSections(cacheObject) {
  if (!cacheObject || typeof cacheObject !== 'object') return null;
  if (cacheObject.sections && typeof cacheObject.sections === 'object') {
    return cacheObject.sections;
  }
  const inner = cacheObject.data;
  if (inner && typeof inner === 'object' &&
      inner.sections && typeof inner.sections === 'object') {
    return inner.sections;
  }
  return null;
}

// One section's value, or undefined when the object carries no such
// section. undefined is the signal the shape test pins: a read that
// resolves to undefined against the server's real output is a broken
// path, and it must fail loudly there — not silently in production.
export function servedSection(cacheObject, sectionName) {
  const sections = servedSections(cacheObject);
  return sections ? sections[sectionName] : undefined;
}

// One section as prompt text: strings pass through, structured sections
// are JSON-encoded, a missing section stays undefined (callers keep
// their existing || '' behavior).
export function servedSectionText(cacheObject, sectionName) {
  const v = servedSection(cacheObject, sectionName);
  if (v === undefined || v === null) return undefined;
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// The flat {NAME: text} context map the AI consumers build: for each
// requested name, the section's text when the served object carries a
// truthy value for it. Mirrors the hand-rolled loops this replaces
// (truthiness gate included).
export function flattenServedSections(cacheObject, sectionNames) {
  const out = {};
  const sections = servedSections(cacheObject);
  if (!sections) return out;
  for (const name of sectionNames) {
    if (sections[name]) {
      out[name] = typeof sections[name] === 'string'
        ? sections[name]
        : JSON.stringify(sections[name]);
    }
  }
  return out;
}

// The envelope object itself (for section_meta and sibling fields), or
// the input unchanged when it is not a wrapped sectioned object.
export function servedEnvelope(cacheObject) {
  if (!cacheObject || typeof cacheObject !== 'object') return cacheObject;
  if (cacheObject.sections && typeof cacheObject.sections === 'object') {
    return cacheObject;
  }
  const inner = cacheObject.data;
  if (inner && typeof inner === 'object' &&
      inner.sections && typeof inner.sections === 'object') {
    return inner;
  }
  return cacheObject;
}

// The exact response shaping api/cache.js's GET performs on a parsed
// stored blob: when the file carries a `data` field, that field IS the
// response's data (the envelope for sectioned keys, the content for
// legacy keys); otherwise the whole parsed object is. api/cache.js
// calls this function — it is not a copy of the logic — so the shape
// test exercises the server's own response code.
export function cacheResponseData(parsed) {
  if (parsed && typeof parsed === 'object' && parsed.data !== undefined) {
    return parsed.data;
  }
  return parsed;
}
