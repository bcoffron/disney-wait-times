// Tests for the salted blob paths (api/lib/salt-paths.js): one shared
// key-construction home for the trip registry, per-trip blobs,
// onboarding drafts and the shared VIP notes record. There is a single
// tier: writers and readers use the current-salt path only. The bare
// (pre-salt) tier is retired -- its objects are deleted, and no code
// may construct a salt-less key for these namespaces again.
//
// The defect classes this guards: (1) a key-construction drift (a
// writer and a reader disagreeing on the path) instantly orphans
// stored trips -- the registry read finds nothing, every code reads
// "not found", and the first save writes a fresh registry containing
// only itself; the shared home is what keeps every stored object
// reachable. (2) A fail-open on a missing salt: with BLOB_PATH_SALT
// unset, key construction used to fall back to the bare path -- a
// path anyone can compute from the public source. Key construction
// now throws instead (fail closed, Dec 10, 2026, Claude msg 239).
//
// Run with Node's built-in runner (no new dependencies):
//   node --test test/salt-rotation.test.mjs
// @vercel/blob and pusher are redirected to inline stubs via
// module.register hooks (the house pattern); global fetch serves blob
// reads from the same in-memory table.
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

// ------------------------------------------------------------ stub wiring
// The blob stub is ETag-faithful (the registry-guard pattern): list()
// results carry an etag, every put assigns a fresh one, and put
// honors ifMatch with a BlobPreconditionFailedError (and refuses
// ifMatch combined with allowOverwrite:false, as the real SDK does).
// Test controls, all read fresh on every call so a test can arm and
// clear them around a single handler invocation:
//   __saltPutLog       [{ pathname, opts }] for every attempted put
//   __saltPutError     fn(pathname, opts) -> Error|null: put throws it
//   __saltPutHook      fn(pathname, opts): runs inside put, BEFORE the
//                      write attempt (can land a "live write" in the
//                      table so a conditional write then fails)
//   __saltAfterPutHook fn(pathname): runs right after a put lands
//   __saltListHook     fn({prefix, limit, cursor}) -> result|null:
//                      overrides list
const blobStubSrc = [
  'const table = () => globalThis.__saltBlobTable;',
  'export class BlobPreconditionFailedError extends Error {',
  '  constructor() { super("Vercel Blob: Precondition failed: ETag mismatch."); this.name = "BlobPreconditionFailedError"; }',
  '}',
  'function freshEtag() { globalThis.__saltEtagSeq = (globalThis.__saltEtagSeq || 0) + 1; return "etag-" + globalThis.__saltEtagSeq; }',
  'function etagOf(k, v) { return v.etag || ("etag-seed-" + k + "|" + v.uploadedAt + "|" + v.body.length); }',
  'export async function list({ prefix, limit, cursor } = {}) {',
  '  const lh = globalThis.__saltListHook;',
  '  if (typeof lh === "function") { const r = lh({ prefix, limit, cursor }); if (r) return r; }',
  '  const t = table(); const out = [];',
  '  for (const [k, v] of t) if (!prefix || k.startsWith(prefix)) out.push({ pathname: k, url: "https://blob.test/" + k, downloadUrl: "https://blob.test/" + k, uploadedAt: v.uploadedAt, size: v.body.length, contentType: v.contentType || "application/json", etag: etagOf(k, v) });',
  '  out.sort((a, b) => a.pathname < b.pathname ? -1 : 1);',
  '  return { blobs: out, hasMore: false, cursor: null };',
  '}',
  'export async function put(pathname, body, opts = {}) {',
  '  const t = table();',
  '  (globalThis.__saltPutLog = globalThis.__saltPutLog || []).push({ pathname, opts: { ...opts } });',
  '  const ef = globalThis.__saltPutError;',
  '  if (typeof ef === "function") { const err = ef(pathname, opts); if (err) throw err; }',
  '  const hk = globalThis.__saltPutHook;',
  '  if (typeof hk === "function") hk(pathname, opts);',
  '  if (opts && opts.ifMatch && opts.allowOverwrite === false) throw new Error("Vercel Blob: ifMatch cannot be combined with allowOverwrite: false");',
  '  if (opts && opts.ifMatch) { const cur = t.get(pathname); if (!cur || etagOf(pathname, cur) !== opts.ifMatch) throw new BlobPreconditionFailedError(); }',
  '  if (opts && opts.allowOverwrite === false && t.has(pathname)) throw new Error("blob already exists");',
  '  const s = typeof body === "string" ? body : new TextDecoder().decode(body);',
  '  t.set(pathname, { body: s, uploadedAt: new Date().toISOString(), contentType: (opts && opts.contentType) || "application/json", etag: freshEtag() });',
  '  const ah = globalThis.__saltAfterPutHook;',
  '  if (typeof ah === "function") ah(pathname);',
  '  return { url: "https://blob.test/" + pathname, downloadUrl: "https://blob.test/" + pathname, pathname, etag: t.get(pathname).etag };',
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
// The production configuration: the current salt is set.
const CUR = 'currentsalt-test';
process.env.BLOB_PATH_SALT = CUR;
process.env.ADMIN_KEY = 'test-admin-key';

const curKey = (name) => 'twize/' + CUR + '/' + name;
const bareKey = (name) => 'twize/' + name;

function freshTable() { globalThis.__saltBlobTable = new Map(); return globalThis.__saltBlobTable; }
function seed(pathname, body, uploadedAt) {
  globalThis.__saltBlobTable.set(pathname, {
    body: typeof body === 'string' ? body : JSON.stringify(body),
    uploadedAt: uploadedAt || '2026-01-01T00:00:00.000Z',
    contentType: 'application/json',
  });
}
function stored(pathname) {
  const e = globalThis.__saltBlobTable.get(pathname);
  return e ? e.body : null;
}

globalThis.fetch = async (url) => {
  const s = String(url);
  const m = s.match(/^https:\/\/blob\.test\/([^?]+)/);
  if (m && globalThis.__saltBlobTable && globalThis.__saltBlobTable.has(m[1])) {
    const body = globalThis.__saltBlobTable.get(m[1]).body;
    return {
      ok: true, status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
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

let tripHandler, notesHandler;
test.before(async () => {
  tripHandler = (await import('../api/trip.js')).default;
  notesHandler = (await import('../api/vipnotes.js')).default;
});

// ------------------------------------------------------------ lib: key tiers
test('lib: no salt configured -> read-key construction throws (fail closed)', async () => {
  delete process.env.BLOB_PATH_SALT;
  const lib = await import('../api/lib/salt-paths.js?case=none');
  assert.throws(() => lib.registryReadKeys(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.registrySnapshotReadKeys(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.tripReadKeys('abc'), /BLOB_PATH_SALT/);
  assert.throws(() => lib.draftReadPrefixes(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.notesReadKeys(), /BLOB_PATH_SALT/);
  process.env.BLOB_PATH_SALT = CUR;
});

test('lib: no salt configured -> write-key construction throws (fail closed)', async () => {
  delete process.env.BLOB_PATH_SALT;
  const lib = await import('../api/lib/salt-paths.js?case=none-write');
  assert.throws(() => lib.registryWriteKey(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.registrySnapshotWriteKeyForDate('2026-12-10'), /BLOB_PATH_SALT/);
  assert.throws(() => lib.registrySnapshotFamilyPrefix(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.tripWriteKey('abc'), /BLOB_PATH_SALT/);
  assert.throws(() => lib.draftWritePrefix(), /BLOB_PATH_SALT/);
  assert.throws(() => lib.draftWriteKey('CODE1'), /BLOB_PATH_SALT/);
  assert.throws(() => lib.notesWriteKey(), /BLOB_PATH_SALT/);
  process.env.BLOB_PATH_SALT = CUR;
});

test('lib: current salt set -> read keys are [salted] only, write salted', async () => {
  process.env.BLOB_PATH_SALT = CUR;
  const lib = await import('../api/lib/salt-paths.js?case=cur');
  assert.deepEqual(lib.registryReadKeys(), [curKey('trip_registry.json')]);
  assert.equal(lib.registryWriteKey(), curKey('trip_registry.json'));
  // The registry snapshots are siblings of the registry itself: same
  // salted segment, dated names (registry recovery snapshot, msg 243;
  // dated generations, msg 245). The undated read key survives only so
  // the sweep can locate the legacy #188 key for removal.
  assert.deepEqual(lib.registrySnapshotReadKeys(), [curKey('trip_registry.snapshot.json')]);
  assert.deepEqual(lib.registrySnapshotReadKeysForDate('2026-12-10'), [curKey('trip_registry.snapshot.2026-12-10.json')]);
  assert.equal(lib.registrySnapshotWriteKeyForDate('2026-12-10'), curKey('trip_registry.snapshot.2026-12-10.json'));
  assert.equal(lib.registrySnapshotFamilyPrefix(), curKey('trip_registry.snapshot.'));
  assert.throws(() => lib.registrySnapshotWriteKeyForDate('10-12-2026'), /YYYY-MM-DD/);
  assert.deepEqual(lib.tripReadKeys('abc'), [curKey('trip_abc.json')]);
  assert.equal(lib.tripWriteKey('abc'), curKey('trip_abc.json'));
  assert.deepEqual(lib.draftReadPrefixes(), [curKey('onboarding-drafts') + '/']);
  assert.equal(lib.draftWriteKey('CODE1'), curKey('onboarding-drafts/CODE1.json'));
  assert.deepEqual(lib.notesReadKeys(), [curKey('vipnotes.json')]);
  assert.equal(lib.notesWriteKey(), curKey('vipnotes.json'));
});

// ------------------------------------------------------------ trip handler
const ROT_CODE = 'ROTCODE1';
const ROT_TRIP = 'rot-trip';
const ROT_REG = { [ROT_CODE]: { tripId: ROT_TRIP, role: 'admin', status: 'active' } };
const ROT_TRIP_DATA = { tripConfig: { days: [{ num: 1, date: 'Dec 20, 2026', park: 'Disneyland' }], schedule: { days: [{ park: 'Disneyland', items: [{ t: '8:00 AM', h: 'Space Mountain', type: 'ride', n: '' }] }] }, onboardingComplete: true } };

function seedTripWorld() {
  freshTable();
  seed(curKey('trip_registry.json'), ROT_REG);
  seed(curKey('trip_' + ROT_TRIP + '.json'), ROT_TRIP_DATA);
  seed(curKey('onboarding-drafts/' + ROT_CODE + '.json'), { code: ROT_CODE, draft: { step: 2 }, updatedAt: '2026-01-01T00:00:00.000Z' });
}

test('trip GET resolves a code whose data lives under the current salt', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'GET', headers: {}, query: { code: ROT_CODE } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.valid, true);
  assert.equal(res.payload.hasTrip, true);
});

test('trip GET does not read the retired bare path: bare-only data is invisible', async () => {
  freshTable();
  // Registry and trip exist ONLY at the bare (pre-salt) path. The bare
  // tier is retired: the salted read must not find them, so the code
  // reads as not found rather than resolving through a guessable path.
  seed(bareKey('trip_registry.json'), ROT_REG);
  seed(bareKey('trip_' + ROT_TRIP + '.json'), ROT_TRIP_DATA);
  const res = mockRes();
  await tripHandler({ method: 'GET', headers: {}, query: { code: ROT_CODE } }, res);
  assert.equal(res.statusCode, 404, JSON.stringify(res.payload));
  assert.equal(res.payload.valid, false);
});

test('trip GET draft resolves under the current salt tier', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'GET', headers: {}, query: { code: ROT_CODE, draft: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.hasDraft, true);
  assert.deepEqual(res.payload.draft, { step: 2 });
});

test('trip POST save writes the trip blob to the current salt path only', async () => {
  freshTable();
  seed(curKey('trip_registry.json'), ROT_REG);
  // A legacy copy of the trip at the retired bare path: the save must
  // not land there, and the bare copy must be left untouched.
  seed(bareKey('trip_' + ROT_TRIP + '.json'), { marker: 'pre-salt copy' });
  const bareBefore = stored(bareKey('trip_' + ROT_TRIP + '.json'));
  const res = mockRes();
  await tripHandler({ method: 'POST', headers: {}, query: {}, body: { code: ROT_CODE, tripData: ROT_TRIP_DATA } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.ok(stored(curKey('trip_' + ROT_TRIP + '.json')), 'trip blob exists at the current salt path');
  assert.equal(stored(bareKey('trip_' + ROT_TRIP + '.json')), bareBefore, 'bare-path blob untouched by the write');
});

test('trip PUT init_registry merges onto the stored registry and writes the current salt path', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'PUT', headers: { 'x-admin-key': 'test-admin-key' }, query: {}, body: { action: 'init_registry', entries: { NEWCODE2: { tripId: 'rot-trip-2', role: 'admin', status: 'active' } } } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const written = JSON.parse(stored(curKey('trip_registry.json')));
  assert.ok(written[ROT_CODE], 'pre-existing entry carried over from the stored registry');
  assert.ok(written.NEWCODE2, 'new entry merged in');
  assert.equal(stored(bareKey('trip_registry.json')), null, 'no registry written to the bare path');
});

test('trip draft save writes to the current salt drafts prefix', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'POST', headers: {}, query: {}, body: { action: 'save_draft', code: ROT_CODE, draft: { step: 5 } } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const written = JSON.parse(stored(curKey('onboarding-drafts/' + ROT_CODE + '.json')));
  assert.deepEqual(written.draft, { step: 5 });
});

// ------------------------------------------------------------ vipnotes handler
test('vipnotes GET reads the current salt record; POST writes the current salt path only', async () => {
  freshTable();
  seed(curKey('vipnotes.json'), { notes: [{ text: 'seed note' }], updated: '2026-01-01T00:00:00.000Z' });
  const g = mockRes();
  await notesHandler({ method: 'GET', headers: {}, query: {} }, g);
  assert.equal(g.statusCode, 200, JSON.stringify(g.payload));
  assert.deepEqual(g.payload.notes, [{ text: 'seed note' }]);

  const p = mockRes();
  await notesHandler({ method: 'POST', headers: {}, query: {}, body: { tripCode: ROT_CODE, notes: [{ text: 'fresh note' }] } }, p);
  assert.equal(p.statusCode, 200, JSON.stringify(p.payload));
  assert.deepEqual(JSON.parse(stored(curKey('vipnotes.json'))).notes, [{ text: 'fresh note' }]);
  assert.equal(stored(bareKey('vipnotes.json')), null, 'no notes record written to the bare path');
});
