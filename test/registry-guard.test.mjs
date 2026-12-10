// Tests for the registry guard (Claude msg 237 section 2): the trip
// registry is a shared read-modify-write blob backing trip-code
// validation, and the pre-guard code could destroy it two ways --
//   (1) readRegistry() returned {} on ANY failure (non-ok fetch, list
//       error, parse error), and init_registry merged the caller's
//       entries into that {} and wrote it back, replacing the real
//       registry with only the new entries;
//   (2) registry writes were unconditional read-modify-write, so two
//       overlapping registrations silently dropped one another's codes.
// The guard: reads classify the ONE salted tier FOUND / MISSING /
// UNREADABLE (hard error, request fails, no write of any kind), and
// writes go through updateRegistry -- fresh read, mutation applied to
// that state, conditional write on the version's ETag (put ifMatch),
// bounded re-read/re-apply retry, create-only when the salted key has
// no blob yet. (Re-based to a single tier Dec 10, 2026, Claude
// msg 239: the bare pre-salt tier is retired, so there is no second
// tier to fall through to -- the guard's real cases on one tier are
// missing versus unreadable.)
// MISSING gets one more distinction (Dec 10, 2026, Claude msg 241):
// missing-with-no-trips is a brand-new store and first creation
// proceeds; missing-WITH-trips means the registry was deleted under a
// live store, and recreating it from one caller's entries would
// strand every other trip (its code stops resolving) -- the write
// refuses, exactly like UNREADABLE, before anything writes. A failed
// trips inventory on that path refuses too (fail closed).
//
// Run with Node's built-in runner (no new dependencies):
//   node --test test/registry-guard.test.mjs
// @vercel/blob and pusher are redirected to inline stubs via
// module.register hooks (the house pattern). The blob stub is
// ETag-faithful: every put assigns a fresh etag, list() results carry
// it, put honors ifMatch with a BlobPreconditionFailedError, and a
// one-shot interference hook lets a test land a "concurrent" write
// between the handler's read and its conditional write.
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

// ------------------------------------------------------------ stub wiring
const blobStubSrc = [
  'export class BlobPreconditionFailedError extends Error {',
  '  constructor() { super("Vercel Blob: Precondition failed: ETag mismatch."); this.name = "BlobPreconditionFailedError"; }',
  '}',
  'const table = () => globalThis.__guardBlobTable;',
  'function freshEtag() { globalThis.__guardEtagSeq = (globalThis.__guardEtagSeq || 0) + 1; return "etag-" + globalThis.__guardEtagSeq; }',
  'export async function list({ prefix, limit, cursor } = {}) {',
  '  if (globalThis.__guardListFaultPrefix && prefix === globalThis.__guardListFaultPrefix) throw new Error("list boom");',
  '  const t = table(); const out = [];',
  '  for (const [k, v] of t) if (!prefix || k.startsWith(prefix)) out.push({ pathname: k, url: "https://blob.test/" + k, downloadUrl: "https://blob.test/" + k, uploadedAt: v.uploadedAt, size: v.body.length, contentType: v.contentType || "application/json", etag: v.etag });',
  '  out.sort((a, b) => a.pathname < b.pathname ? -1 : 1);',
  '  return { blobs: out, hasMore: false, cursor: null };',
  '}',
  'export async function put(pathname, body, opts = {}) {',
  '  const t = table();',
  '  if (pathname.endsWith("trip_registry.json")) globalThis.__guardRegistryPutAttempts = (globalThis.__guardRegistryPutAttempts || 0) + 1;',
  '  if (globalThis.__guardPutInterference) { const f = globalThis.__guardPutInterference; globalThis.__guardPutInterference = null; await f(pathname); }',
  '  if (opts && opts.ifMatch !== undefined) {',
  '    const cur = t.get(pathname);',
  '    if (!cur || cur.etag !== opts.ifMatch) throw new BlobPreconditionFailedError();',
  '  }',
  '  if (opts && opts.allowOverwrite === false && t.has(pathname)) throw new Error("blob already exists");',
  '  const s = typeof body === "string" ? body : new TextDecoder().decode(body);',
  '  t.set(pathname, { body: s, uploadedAt: new Date().toISOString(), contentType: (opts && opts.contentType) || "application/json", etag: freshEtag() });',
  '  return { url: "https://blob.test/" + pathname, pathname, etag: t.get(pathname).etag };',
  '}',
  'export async function del(urls) {',
  '  const t = table(); const arr = Array.isArray(urls) ? urls : [urls];',
  '  for (const [k] of t) if (arr.includes("https://blob.test/" + k)) t.delete(k);',
  '}',
  'export async function head() { return null; }',
].join('\n');

const pusherStubSrc = 'export default class Pusher { constructor() {} async trigger() { return {}; } }';
const webpushStubSrc = 'export default { setVapidDetails() {}, sendNotification: async () => ({}), generateVAPIDKeys: () => ({ publicKey: "", privateKey: "" }) };';

const hooksSrc = [
  'let blobUrl = ""; let pusherUrl = ""; let wpUrl = "";',
  'export async function initialize(data) { blobUrl = data.blob; pusherUrl = data.pusher; wpUrl = data.wp; }',
  'export async function resolve(specifier, context, nextResolve) {',
  '  if (specifier === "@vercel/blob") return { url: blobUrl, shortCircuit: true };',
  '  if (specifier === "pusher") return { url: pusherUrl, shortCircuit: true };',
  '  if (specifier === "web-push") return { url: wpUrl, shortCircuit: true };',
  '  return nextResolve(specifier, context);',
  '}',
].join('\n');

register('data:text/javascript;base64,' + Buffer.from(hooksSrc).toString('base64'), {
  data: {
    blob: 'data:text/javascript;base64,' + Buffer.from(blobStubSrc).toString('base64'),
    pusher: 'data:text/javascript;base64,' + Buffer.from(pusherStubSrc).toString('base64'),
    wp: 'data:text/javascript;base64,' + Buffer.from(webpushStubSrc).toString('base64'),
  },
});

// ------------------------------------------------------------ environment
// Single-tier configuration: one current salt, one registry key. The
// bare path below is the retired pre-salt location, seeded only to
// prove it is never read or written.
const SALT_B = 'salt-b-test';
process.env.BLOB_PATH_SALT = SALT_B;
process.env.ADMIN_KEY = 'test-admin-key';

const regKeyB = 'twize/' + SALT_B + '/trip_registry.json'; // the one tier
const regKeyBare = 'twize/trip_registry.json'; // retired pre-salt path

function freshTable() {
  globalThis.__guardBlobTable = new Map();
  globalThis.__guardEtagSeq = 0;
  globalThis.__guardRegistryPutAttempts = 0;
  globalThis.__guardPutInterference = null;
  globalThis.__guardFetchFaults = new Map();
  globalThis.__guardListFaultPrefix = null;
  return globalThis.__guardBlobTable;
}
function seed(pathname, body) {
  globalThis.__guardEtagSeq = (globalThis.__guardEtagSeq || 0) + 1;
  globalThis.__guardBlobTable.set(pathname, {
    body: typeof body === 'string' ? body : JSON.stringify(body),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    contentType: 'application/json',
    etag: 'etag-' + globalThis.__guardEtagSeq,
  });
}
function stored(pathname) {
  const e = globalThis.__guardBlobTable.get(pathname);
  return e ? e.body : null;
}
function storedJson(pathname) {
  const s = stored(pathname);
  return s ? JSON.parse(s) : null;
}

globalThis.fetch = async (url) => {
  const s = String(url);
  const m = s.match(/^https:\/\/blob\.test\/([^?]+)/);
  const pathname = m ? decodeURIComponent(m[1]) : null;
  const fault = pathname ? globalThis.__guardFetchFaults.get(pathname) : null;
  if (fault === 'throw') throw new Error('fetch boom');
  if (fault === 'http500') {
    return { ok: false, status: 500, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  }
  if (pathname && globalThis.__guardBlobTable && globalThis.__guardBlobTable.has(pathname)) {
    const body = globalThis.__guardBlobTable.get(pathname).body;
    return {
      ok: true, status: 200,
      text: async () => body,
      json: async () => { if (fault === 'badjson') throw new SyntaxError('Unexpected token'); return JSON.parse(body); },
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    };
  }
  return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
};

function mockRes() {
  const r = { statusCode: 0, payload: null };
  r.setHeader = () => {};
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (o) => { r.payload = o; return r; };
  r.end = () => r;
  return r;
}
function getReq(code, extra = {}) {
  return { method: 'GET', query: { code, draft: '1' }, headers: {}, body: null, ...extra };
}
function putReq(body) {
  return { method: 'PUT', query: {}, headers: { 'x-admin-key': 'test-admin-key' }, body };
}

const adminEntry = (tripId) => ({ tripId, role: 'admin', status: 'active' });
const guestEntry = (tripId, leaderCode) => ({ tripId, role: 'guest', status: 'active', leaderCode, pairedAt: '2026-01-01T00:00:00.000Z' });

let handler;
test.before(async () => {
  handler = (await import('../api/trip.js')).default;
});

// ------------------------------------------------------- (a) missing
test('a registry stored only at the retired bare path is MISSING (never read)', async () => {
  freshTable();
  // Registry exists ONLY at the retired bare path; the salted tier is
  // empty. Single-tier world: that is MISSING -- the code reads as not
  // found, never resolved through the guessable bare path.
  seed(regKeyBare, { KEEPA: { ...adminEntry('t-keep'), guestCode: 'KEEPA-G' }, 'KEEPA-G': guestEntry('t-keep', 'KEEPA') });
  const res = mockRes();
  await handler(getReq('KEEPA'), res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.valid, false);
});

test('no registry anywhere reads as empty (code not found, not an error)', async () => {
  freshTable();
  const res = mockRes();
  await handler(getReq('NOPE'), res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.valid, false);
});

// ------------------------------------------------------------ (b) unreadable
test('an UNREADABLE registry fails every request, and init_registry writes nothing', async () => {
  freshTable();
  seed(regKeyB, { GOOD1: { ...adminEntry('t-good'), guestCode: 'GOOD1-G' }, 'GOOD1-G': guestEntry('t-good', 'GOOD1') });
  seed(regKeyBare, { OLDONLY: { ...adminEntry('t-old'), guestCode: 'OLDONLY-G' }, 'OLDONLY-G': guestEntry('t-old', 'OLDONLY') });
  const beforeB = stored(regKeyB);
  const beforeA = stored(regKeyBare);
  globalThis.__guardFetchFaults.set(regKeyB, 'http500');

  // The code that IS in the unreadable registry: the request fails
  // outright (pre-guard this read as {} -> 404 "Code not found").
  await assert.rejects(() => handler(getReq('GOOD1'), mockRes()), /[Rr]egistry/);
  // A code that exists only at the retired bare path must NOT resolve
  // either: an unreadable salted registry never degrades to any other
  // source.
  await assert.rejects(() => handler(getReq('OLDONLY'), mockRes()), /[Rr]egistry/);

  // init_registry must fail and write nothing at all.
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { NEWCODE: adminEntry('t-new') } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.error, /registry/i);
  assert.equal(globalThis.__guardRegistryPutAttempts, 0);
  assert.equal(stored(regKeyB), beforeB);
  assert.equal(stored(regKeyBare), beforeA);
});

test('an UNREADABLE registry (corrupt JSON) fails the same way', async () => {
  freshTable();
  seed(regKeyB, '{"GOOD1": {"tripId": "t-good", "role": "admin", "status": "active"');
  globalThis.__guardFetchFaults.set(regKeyB, 'badjson');
  await assert.rejects(() => handler(getReq('GOOD1'), mockRes()), /[Rr]egistry/);
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { NEWCODE: adminEntry('t-new') } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(globalThis.__guardRegistryPutAttempts, 0);
});

test('a list() failure is UNREADABLE, not MISSING (no fallback of any kind)', async () => {
  freshTable();
  seed(regKeyBare, { KEEPA: { ...adminEntry('t-keep'), guestCode: 'KEEPA-G' }, 'KEEPA-G': guestEntry('t-keep', 'KEEPA') });
  globalThis.__guardListFaultPrefix = regKeyB;
  await assert.rejects(() => handler(getReq('KEEPA'), mockRes()), /[Rr]egistry/);
});

// ------------------------------------------------------------ (c) concurrency
test('two concurrent registry mutations both land', async () => {
  freshTable();
  seed(regKeyB, { BASE01: { ...adminEntry('t-base'), guestCode: 'BASE01-G' }, 'BASE01-G': guestEntry('t-base', 'BASE01') });

  // Writer B's completed registration lands between writer A's read of
  // the registry and A's conditional write: the stub fires this inside
  // A's first put, before the ifMatch check, so A's ETag is stale by
  // the time its write is evaluated -- exactly the production race.
  globalThis.__guardPutInterference = async (pathname) => {
    if (pathname !== regKeyB) return;
    const cur = JSON.parse(stored(regKeyB));
    cur.CODEB = { ...adminEntry('t-b'), guestCode: 'CODEB-G' };
    cur['CODEB-G'] = guestEntry('t-b', 'CODEB');
    globalThis.__guardEtagSeq += 1;
    globalThis.__guardBlobTable.set(regKeyB, {
      body: JSON.stringify(cur),
      uploadedAt: new Date().toISOString(),
      contentType: 'application/json',
      etag: 'etag-' + globalThis.__guardEtagSeq,
    });
  };

  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { CODEA: adminEntry('t-a') } }), res);
  assert.equal(res.statusCode, 200);
  // A lost the first race and had to retry on top of B's state.
  assert.ok(globalThis.__guardRegistryPutAttempts >= 2, 'expected a retried conditional write, attempts=' + globalThis.__guardRegistryPutAttempts);
  const final = storedJson(regKeyB);
  assert.ok(final.BASE01, 'base entry kept');
  assert.ok(final.CODEB, 'concurrent writer B entry kept');
  assert.ok(final['CODEB-G'], 'concurrent writer B guest kept');
  assert.ok(final.CODEA, 'writer A entry landed');
  assert.ok(final['CODEA-G'], 'writer A guest pair minted');
  assert.deepEqual(Object.keys(final).sort(), res.payload.codes.slice().sort());
});

// ------------------------------------------------------------ preserved behavior
test('first creation is create-only and pairs the code from birth', async () => {
  freshTable();
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { FIRST1: adminEntry('t-first') } }), res);
  assert.equal(res.statusCode, 200);
  const final = storedJson(regKeyB);
  assert.ok(final.FIRST1);
  assert.ok(final['FIRST1-G'], 'guest pair minted in the same write');
  assert.equal(res.payload.pairs.FIRST1, 'FIRST1-G');
});

test('init_registry never merges from the bare path: a bare-only registry is invisible', async () => {
  freshTable();
  // The retired two-tier case carried older-tier entries into the
  // write-tier registry. Single-tier world: the bare registry does not
  // exist as far as any reader or writer is concerned, so nothing
  // carries over -- the new registry is created at the salted key
  // holding only the new entries, and the bare blob is untouched.
  seed(regKeyBare, { KEEPA: { ...adminEntry('t-keep'), guestCode: 'KEEPA-G' }, 'KEEPA-G': guestEntry('t-keep', 'KEEPA') });
  const bareBefore = stored(regKeyBare);
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { NEWCODE: adminEntry('t-new') } }), res);
  assert.equal(res.statusCode, 200);
  const atSalted = storedJson(regKeyB);
  assert.ok(atSalted.NEWCODE, 'new entry written at the salted key');
  assert.ok(atSalted['NEWCODE-G'], 'new pair minted');
  assert.equal(atSalted.KEEPA, undefined, 'bare-path entries are NOT carried over');
  assert.equal(stored(regKeyBare), bareBefore, 'bare blob untouched');
  // And the bare-only code still does not resolve.
  const res2 = mockRes();
  await handler(getReq('KEEPA'), res2);
  assert.equal(res2.statusCode, 404);
  assert.equal(res2.payload.valid, false);
});

// ------------------------------------------------- (d) missing anomaly
const tripKeyB = (tripId) => 'twize/' + SALT_B + '/trip_' + tripId + '.json';
const tripsPrefixB = 'twize/' + SALT_B + '/trip_';

test('a MISSING registry with trip blobs present is an anomaly: init_registry refuses and writes nothing', async () => {
  freshTable();
  // The store is live (a trip blob exists) but the registry blob is
  // gone -- it was deleted, not never-created. Recreating it from this
  // one caller's entries would strand the existing trip.
  seed(tripKeyB('t-orphan'), { tripConfig: { tripName: 'Orphaned trip' } });
  const before = stored(tripKeyB('t-orphan'));
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { NEWCODE: adminEntry('t-new') } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.error, /registry/i);
  assert.equal(globalThis.__guardRegistryPutAttempts, 0, 'no registry put attempted');
  assert.equal(stored(regKeyB), null, 'no fresh registry created over a live store');
  assert.equal(stored(tripKeyB('t-orphan')), before, 'trip blob untouched');
  assert.equal(globalThis.__guardBlobTable.size, 1, 'zero writes of any kind');
});

test('a MISSING registry with no trip blobs still creates: other namespaces do not block first creation', async () => {
  freshTable();
  // A brand-new store may legitimately hold non-trip objects (the
  // shared notes record, an onboarding draft) before its first code
  // is registered. Only TRIP blobs make a missing registry anomalous.
  seed('twize/' + SALT_B + '/vipnotes.json', { notes: [] });
  seed('twize/' + SALT_B + '/onboarding-drafts/DRAFT1.json', { version: 1 });
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { FIRST1: adminEntry('t-first') } }), res);
  assert.equal(res.statusCode, 200);
  const final = storedJson(regKeyB);
  assert.ok(final.FIRST1, 'registry created at the salted key with the new entry');
  assert.ok(final['FIRST1-G'], 'guest pair minted in the same write');
});

test('a failed trips inventory on the MISSING path refuses too (fail closed)', async () => {
  freshTable();
  seed(tripKeyB('t-orphan'), { tripConfig: { tripName: 'Orphaned trip' } });
  globalThis.__guardListFaultPrefix = tripsPrefixB;
  const res = mockRes();
  await handler(putReq({ action: 'init_registry', entries: { NEWCODE: adminEntry('t-new') } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.error, /registry/i);
  assert.equal(globalThis.__guardRegistryPutAttempts, 0);
  assert.equal(stored(regKeyB), null, 'no fresh registry created when the inventory could not run');
});
