// Tests for the BLOB_PATH_SALT rotation (Claude msg 234 + msg 236
// ordering): one shared key-construction home (api/lib/salt-paths.js),
// writers switched to the incoming salt first, readers falling back
// through the current salt to the bare path, and the phase-gated
// migration endpoint (api/salt-migrate.js) that copies old -> new
// only where the new path is empty and deletes the old paths only
// after the new set is proven complete.
//
// The defect class this guards: a naive salt flip (change the env
// value, nothing else) instantly orphans every stored trip -- the
// registry read finds nothing, every code reads "not found", and the
// first save writes a fresh registry containing only itself. The
// dual-tier read order plus copy-if-absent migration is what makes
// the rotation lossless.
//
// The hardening block at the end (Claude msg 237) pins the migration
// endpoint's fail-closed behavior: write errors are failures (never
// "already present" by assumption), copies and syncs are hash- and
// ETag-verified, a newer post-flip write is allowed to differ, the
// bare tier blocks deletion, and an un-completable listing errors
// out instead of silently truncating.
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
//                      overrides list (pagination failure drills)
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
// The rotation-era configuration: current salt + incoming salt both set.
const OLD = 'oldsalt-test';
const NEW = 'newsalt-test';
process.env.BLOB_PATH_SALT = OLD;
process.env.BLOB_PATH_SALT_NEXT = NEW;
process.env.ADMIN_KEY = 'test-admin-key';
process.env.BLOG_AGENT_TOKEN = 'test-agent-token';

const oldKey = (name) => 'twize/' + OLD + '/' + name;
const newKey = (name) => 'twize/' + NEW + '/' + name;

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

let tripHandler, notesHandler, migrateHandler;
test.before(async () => {
  tripHandler = (await import('../api/trip.js')).default;
  notesHandler = (await import('../api/vipnotes.js')).default;
  migrateHandler = (await import('../api/salt-migrate.js')).default;
});

// ------------------------------------------------------------ lib: key tiers
test('lib: no salts configured -> every key is the bare path', async () => {
  delete process.env.BLOB_PATH_SALT;
  delete process.env.BLOB_PATH_SALT_NEXT;
  const lib = await import('../api/lib/salt-paths.js?case=none');
  assert.deepEqual(lib.registryReadKeys(), ['twize/trip_registry.json']);
  assert.equal(lib.registryWriteKey(), 'twize/trip_registry.json');
  assert.deepEqual(lib.tripReadKeys('abc'), ['twize/trip_abc.json']);
  assert.equal(lib.tripWriteKey('abc'), 'twize/trip_abc.json');
  assert.deepEqual(lib.draftReadPrefixes(), ['twize/onboarding-drafts/']);
  assert.equal(lib.draftWriteKey('CODE1'), 'twize/onboarding-drafts/CODE1.json');
  assert.deepEqual(lib.notesReadKeys(), ['twize/vipnotes.json']);
  assert.equal(lib.notesWriteKey(), 'twize/vipnotes.json');
});

test('lib: current salt only -> read [current, bare], write current', async () => {
  process.env.BLOB_PATH_SALT = OLD;
  delete process.env.BLOB_PATH_SALT_NEXT;
  const lib = await import('../api/lib/salt-paths.js?case=old');
  assert.deepEqual(lib.registryReadKeys(), [oldKey('trip_registry.json'), 'twize/trip_registry.json']);
  assert.equal(lib.registryWriteKey(), oldKey('trip_registry.json'));
  assert.deepEqual(lib.tripReadKeys('abc'), [oldKey('trip_abc.json'), 'twize/trip_abc.json']);
  assert.equal(lib.WRITE_SALT, OLD);
});

test('lib: rotation era -> read [next, current, bare], write next only', async () => {
  process.env.BLOB_PATH_SALT = OLD;
  process.env.BLOB_PATH_SALT_NEXT = NEW;
  const lib = await import('../api/lib/salt-paths.js?case=both');
  assert.deepEqual(lib.registryReadKeys(), [newKey('trip_registry.json'), oldKey('trip_registry.json'), 'twize/trip_registry.json']);
  assert.equal(lib.registryWriteKey(), newKey('trip_registry.json'));
  assert.equal(lib.tripWriteKey('abc'), newKey('trip_abc.json'));
  assert.deepEqual(lib.tripReadKeys('abc'), [newKey('trip_abc.json'), oldKey('trip_abc.json'), 'twize/trip_abc.json']);
  assert.deepEqual(lib.draftReadPrefixes(), [newKey('onboarding-drafts') + '/', oldKey('onboarding-drafts') + '/', 'twize/onboarding-drafts/']);
  assert.equal(lib.draftWriteKey('CODE1'), newKey('onboarding-drafts/CODE1.json'));
  assert.deepEqual(lib.notesReadKeys(), [newKey('vipnotes.json'), oldKey('vipnotes.json'), 'twize/vipnotes.json']);
  assert.equal(lib.notesWriteKey(), newKey('vipnotes.json'));
  assert.equal(lib.WRITE_SALT, NEW);
});

test('lib: incoming salt only -> read [next, bare], write next', async () => {
  delete process.env.BLOB_PATH_SALT;
  process.env.BLOB_PATH_SALT_NEXT = NEW;
  const lib = await import('../api/lib/salt-paths.js?case=next');
  assert.deepEqual(lib.registryReadKeys(), [newKey('trip_registry.json'), 'twize/trip_registry.json']);
  assert.equal(lib.registryWriteKey(), newKey('trip_registry.json'));
  // restore the suite configuration for the handler tests
  process.env.BLOB_PATH_SALT = OLD;
  process.env.BLOB_PATH_SALT_NEXT = NEW;
});

test('lib: identical salts collapse to one tier', async () => {
  process.env.BLOB_PATH_SALT = OLD;
  process.env.BLOB_PATH_SALT_NEXT = OLD;
  const lib = await import('../api/lib/salt-paths.js?case=same');
  assert.deepEqual(lib.registryReadKeys(), [oldKey('trip_registry.json'), 'twize/trip_registry.json']);
  process.env.BLOB_PATH_SALT_NEXT = NEW;
});

// ------------------------------------------------------------ trip handler
const ROT_CODE = 'ROTCODE1';
const ROT_TRIP = 'rot-trip';
const ROT_REG = { [ROT_CODE]: { tripId: ROT_TRIP, role: 'admin', status: 'active' } };
const ROT_TRIP_DATA = { tripConfig: { days: [{ num: 1, date: 'Dec 20, 2026', park: 'Disneyland' }], schedule: { days: [{ park: 'Disneyland', items: [{ t: '8:00 AM', h: 'Space Mountain', type: 'ride', n: '' }] }] }, onboardingComplete: true } };

function seedTripWorld() {
  freshTable();
  seed(oldKey('trip_registry.json'), ROT_REG);
  seed(oldKey('trip_' + ROT_TRIP + '.json'), ROT_TRIP_DATA);
  seed(oldKey('onboarding-drafts/' + ROT_CODE + '.json'), { code: ROT_CODE, draft: { step: 2 }, updatedAt: '2026-01-01T00:00:00.000Z' });
}

test('trip GET resolves a code whose data lives only under the current salt', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'GET', headers: {}, query: { code: ROT_CODE } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.valid, true);
  assert.equal(res.payload.hasTrip, true);
});

test('trip GET draft resolves under the current salt tier', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'GET', headers: {}, query: { code: ROT_CODE, draft: '1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.hasDraft, true);
  assert.deepEqual(res.payload.draft, { step: 2 });
});

test('trip POST save writes the trip blob to the NEW salt path only', async () => {
  seedTripWorld();
  const before = stored(oldKey('trip_' + ROT_TRIP + '.json'));
  const res = mockRes();
  await tripHandler({ method: 'POST', headers: {}, query: {}, body: { code: ROT_CODE, tripData: ROT_TRIP_DATA } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.ok(stored(newKey('trip_' + ROT_TRIP + '.json')), 'trip blob exists at the new path');
  assert.equal(stored(oldKey('trip_' + ROT_TRIP + '.json')), before, 'old-path blob untouched by the write');
});

test('trip PUT init_registry merges onto the fallback-read registry and writes NEW', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'PUT', headers: { 'x-admin-key': 'test-admin-key' }, query: {}, body: { action: 'init_registry', entries: { NEWCODE2: { tripId: 'rot-trip-2', role: 'admin', status: 'active' } } } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const written = JSON.parse(stored(newKey('trip_registry.json')));
  assert.ok(written[ROT_CODE], 'pre-existing entry carried over from the old-path registry');
  assert.ok(written.NEWCODE2, 'new entry merged in');
});

test('trip draft save writes to the NEW salt drafts prefix', async () => {
  seedTripWorld();
  const res = mockRes();
  await tripHandler({ method: 'POST', headers: {}, query: {}, body: { action: 'save_draft', code: ROT_CODE, draft: { step: 5 } } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const written = JSON.parse(stored(newKey('onboarding-drafts/' + ROT_CODE + '.json')));
  assert.deepEqual(written.draft, { step: 5 });
});

// ------------------------------------------------------------ vipnotes handler
test('vipnotes GET falls back to the current salt; POST writes NEW only', async () => {
  freshTable();
  seed(oldKey('vipnotes.json'), { notes: [{ text: 'seed note' }], updated: '2026-01-01T00:00:00.000Z' });
  const g = mockRes();
  await notesHandler({ method: 'GET', headers: {}, query: {} }, g);
  assert.equal(g.statusCode, 200, JSON.stringify(g.payload));
  assert.deepEqual(g.payload.notes, [{ text: 'seed note' }]);

  const p = mockRes();
  await notesHandler({ method: 'POST', headers: {}, query: {}, body: { tripCode: ROT_CODE, notes: [{ text: 'fresh note' }] } }, p);
  assert.equal(p.statusCode, 200, JSON.stringify(p.payload));
  assert.deepEqual(JSON.parse(stored(newKey('vipnotes.json'))).notes, [{ text: 'fresh note' }]);
  assert.deepEqual(JSON.parse(stored(oldKey('vipnotes.json'))).notes, [{ text: 'seed note' }], 'old-path record untouched');
});

// ------------------------------------------------------------ migrate endpoint
function seedMigrateWorld() {
  freshTable();
  seed(oldKey('trip_registry.json'), ROT_REG);
  seed(oldKey('vipnotes.json'), { notes: [], updated: '2026-01-01T00:00:00.000Z' });
  seed(oldKey('trip_trip-a.json'), { marker: 'a-old' });
  seed(oldKey('trip_trip-b.json'), { marker: 'b-old' });
  seed(oldKey('onboarding-drafts/DRAFT1.json'), { code: 'DRAFT1', draft: { step: 1 } });
  // A post-flip write already sitting at the new path: fresher than old.
  seed(newKey('trip_trip-a.json'), { marker: 'a-new-fresher' }, '2026-06-01T00:00:00.000Z');
}

async function migrate(body, headers) {
  const res = mockRes();
  await migrateHandler({ method: 'POST', headers: headers || { 'x-admin-key': 'test-agent-token' }, query: {}, body }, res);
  return res;
}

test('migrate: unauthenticated calls are refused', async () => {
  seedMigrateWorld();
  const noAuth = await migrate({ action: 'status' }, {});
  assert.equal(noAuth.statusCode, 401);
  const badAuth = await migrate({ action: 'status' }, { 'x-admin-key': 'wrong' });
  assert.equal(badAuth.statusCode, 401);
});

test('migrate: status reports per-tier counts and the write tier', async () => {
  seedMigrateWorld();
  const res = await migrate({ action: 'status' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.writeTier, 'next');
  assert.equal(res.payload.tiers.current.total, 5);
  assert.equal(res.payload.tiers.next.total, 1);
  assert.equal(res.payload.tiers.bare.total, 0);
});

test('migrate: copy is copy-if-absent and idempotent', async () => {
  seedMigrateWorld();
  const first = await migrate({ action: 'copy' });
  assert.equal(first.statusCode, 200, JSON.stringify(first.payload));
  assert.equal(first.payload.copied.total, 4);
  assert.equal(first.payload.alreadyPresent.total, 1);
  assert.equal(stored(newKey('trip_trip-a.json')), JSON.stringify({ marker: 'a-new-fresher' }), 'post-flip write never overwritten');
  assert.equal(stored(newKey('trip_registry.json')), stored(oldKey('trip_registry.json')), 'registry copied byte-for-byte');
  assert.equal(stored(newKey('onboarding-drafts/DRAFT1.json')), stored(oldKey('onboarding-drafts/DRAFT1.json')));

  const second = await migrate({ action: 'copy' });
  assert.equal(second.payload.copied.total, 0);
  assert.equal(second.payload.alreadyPresent.total, 5);
});

test('migrate: delete-old refuses while a counterpart is missing, deletes nothing', async () => {
  seedMigrateWorld();
  await migrate({ action: 'copy' });
  globalThis.__saltBlobTable.delete(newKey('onboarding-drafts/DRAFT1.json'));
  const res = await migrate({ action: 'delete-old' });
  assert.equal(res.statusCode, 409, JSON.stringify(res.payload));
  assert.deepEqual(res.payload.missing, ['onboarding-drafts/DRAFT1.json']);
  assert.ok(stored(oldKey('onboarding-drafts/DRAFT1.json')), 'old draft still present after refusal');
  assert.ok(stored(oldKey('trip_registry.json')), 'old registry still present after refusal');
});

test('migrate: delete-old removes every old-path object once the set is complete', async () => {
  seedMigrateWorld();
  await migrate({ action: 'copy' });
  const res = await migrate({ action: 'delete-old' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.deleted.total, 5);
  for (const name of ['trip_registry.json', 'vipnotes.json', 'trip_trip-a.json', 'trip_trip-b.json', 'onboarding-drafts/DRAFT1.json']) {
    assert.equal(stored(oldKey(name)), null, name + ' gone from the old path');
    assert.ok(stored(newKey(name)), name + ' present at the new path');
  }
  const status = await migrate({ action: 'status' });
  assert.equal(status.payload.tiers.current.total, 0);
  assert.equal(status.payload.tiers.next.total, 5);
});

test('migrate: delete-old syncs a straggler write that landed on the old path after the copy', async () => {
  freshTable();
  // Old copy is NEWER than the new-path copy: a save that was in flight
  // across the flip and landed on the old path after the copy ran.
  seed(oldKey('trip_trip-c.json'), { marker: 'c-freshest' }, '2026-06-02T00:00:00.000Z');
  seed(newKey('trip_trip-c.json'), { marker: 'c-stale-copy' }, '2026-06-01T00:00:00.000Z');
  const res = await migrate({ action: 'delete-old' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.synced, 1);
  assert.equal(stored(newKey('trip_trip-c.json')), JSON.stringify({ marker: 'c-freshest' }), 'freshest bytes survive at the new path');
  assert.equal(stored(oldKey('trip_trip-c.json')), null);
});

// ------------------------------------------------------------ migrate hardening (msg 237)
// The pre-hardening endpoint counted ANY put() exception as "lost a
// race, already present", verified deletion counterparts by existence
// only, synced stragglers from a stale snapshot with an unconditional
// overwrite, silently truncated listings at the page cap, and wrote
// copies with the SDK's default cache settings instead of the live
// writers'. These cases pin the hardened behavior.

test('migrate hardening: copy fails closed on storage write errors (network / access / rate-limit)', async () => {
  const drills = [
    ['network', () => new Error('fetch failed: socket hang up (network error)'), 'network'],
    ['access', () => new Error('Vercel Blob: Access denied: invalid token (403)'), 'access-denied'],
    ['rate-limit', () => new Error('Vercel Blob: rate limited: too many requests (429)'), 'rate-limited'],
  ];
  for (const [label, makeErr, cls] of drills) {
    seedMigrateWorld();
    // trip_trip-a is already present (newer) at the new path; the first
    // real write of the phase is trip_trip-b, and it fails.
    globalThis.__saltPutError = () => makeErr();
    try {
      const res = await migrate({ action: 'copy' });
      assert.equal(res.statusCode, 500, label + ': ' + JSON.stringify(res.payload));
      assert.equal(res.payload.ok, false, label);
      assert.equal(res.payload.failures.length, 1, label);
      assert.equal(res.payload.failures[0].name, 'trip_trip-b.json', label + ': failure names the object, namespace-relative');
      assert.equal(res.payload.failures[0].errorClass, cls, label + ': sanitized error class');
      assert.equal(res.payload.copied.total, 0, label + ': nothing counted as copied');
      assert.equal(res.payload.alreadyPresent.total, 1, label + ': only the verified pre-existing object counts as present -- the failed write is NOT counted present');
      assert.equal(stored(newKey('trip_trip-b.json')), null, label + ': failed write left no destination');
      assert.ok(!JSON.stringify(res.payload).includes(NEW) && !JSON.stringify(res.payload).includes(OLD), label + ': no salt value leaks into the failure record');
    } finally {
      globalThis.__saltPutError = null;
    }
  }
});

test('migrate hardening: copy verifies the landed bytes and refuses to count a corrupted write', async () => {
  freshTable();
  seed(oldKey('trip_trip-a.json'), { marker: 'a-old' });
  // The write "lands" but the stored bytes are not the source bytes.
  globalThis.__saltAfterPutHook = (pathname) => {
    const e = globalThis.__saltBlobTable.get(pathname);
    if (e) e.body = JSON.stringify({ marker: 'corrupted' });
  };
  try {
    const res = await migrate({ action: 'copy' });
    assert.equal(res.statusCode, 500, JSON.stringify(res.payload));
    assert.equal(res.payload.failures.length, 1);
    assert.equal(res.payload.failures[0].name, 'trip_trip-a.json');
    assert.equal(res.payload.failures[0].errorClass, 'verify-mismatch');
    assert.equal(res.payload.copied.total, 0, 'an unverified write is never counted');
  } finally {
    globalThis.__saltAfterPutHook = null;
  }
});

test('migrate hardening: an object edited after the flip (newer, different hash) is accepted by copy and does not block delete-old', async () => {
  freshTable();
  seed(oldKey('trip_trip-a.json'), { marker: 'a-old' }, '2026-01-01T00:00:00.000Z');
  seed(newKey('trip_trip-a.json'), { marker: 'a-edited-post-flip' }, '2026-06-01T00:00:00.000Z');
  const c = await migrate({ action: 'copy' });
  assert.equal(c.statusCode, 200, JSON.stringify(c.payload));
  assert.equal(c.payload.copied.total, 0);
  assert.equal(c.payload.alreadyPresent.total, 1, 'the newer write is accepted as the destination state');
  assert.equal(stored(newKey('trip_trip-a.json')), JSON.stringify({ marker: 'a-edited-post-flip' }), 'post-flip edit untouched by copy');
  const d = await migrate({ action: 'delete-old' });
  assert.equal(d.statusCode, 200, JSON.stringify(d.payload));
  assert.equal(d.payload.deleted.total, 1);
  assert.equal(d.payload.synced, 0, 'no sync: the newer write supersedes the old copy');
  assert.equal(stored(oldKey('trip_trip-a.json')), null);
  assert.equal(stored(newKey('trip_trip-a.json')), JSON.stringify({ marker: 'a-edited-post-flip' }), 'post-flip edit survives delete-old');
});

test('migrate hardening: delete-old block list names a missing counterpart and the sync never creates it', async () => {
  freshTable();
  seed(oldKey('trip_trip-a.json'), { marker: 'a-old' });
  seed(oldKey('trip_trip-b.json'), { marker: 'b-old' });
  seed(newKey('trip_trip-b.json'), { marker: 'b-old' });
  const putsBefore = (globalThis.__saltPutLog || []).length;
  const res = await migrate({ action: 'delete-old' });
  assert.equal(res.statusCode, 409, JSON.stringify(res.payload));
  assert.deepEqual(res.payload.blocked, ['trip_trip-a.json']);
  assert.equal(stored(newKey('trip_trip-a.json')), null, 'the missing destination was not created');
  const puts = (globalThis.__saltPutLog || []).slice(putsBefore);
  assert.equal(puts.filter((p) => p.pathname === newKey('trip_trip-a.json')).length, 0, 'no write of any kind was attempted to the missing destination');
  assert.ok(stored(oldKey('trip_trip-a.json')), 'nothing deleted');
  assert.ok(stored(oldKey('trip_trip-b.json')), 'nothing deleted, including objects that were fine');
});

test('migrate hardening: a write landing mid-sync fails the conditional write and is never clobbered', async () => {
  freshTable();
  // Straggler setup: the old copy is fresher than the new-path copy,
  // so delete-old must sync -- conditionally.
  seed(oldKey('trip_trip-c.json'), { marker: 'c-old-freshest' }, '2026-06-02T00:00:00.000Z');
  seed(newKey('trip_trip-c.json'), { marker: 'c-stale-copy' }, '2026-06-01T00:00:00.000Z');
  let raced = false;
  globalThis.__saltPutHook = (pathname, opts) => {
    if (pathname === newKey('trip_trip-c.json') && opts && opts.ifMatch && !raced) {
      raced = true;
      // A live write lands at the new path between the sync's
      // observation (inventory + ETag) and its overwrite attempt.
      globalThis.__saltBlobTable.set(pathname, {
        body: JSON.stringify({ marker: 'c-live-write' }),
        uploadedAt: '2026-06-03T00:00:00.000Z',
        contentType: 'application/json',
        etag: 'etag-raced',
      });
    }
  };
  try {
    const res = await migrate({ action: 'delete-old' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(raced, true, 'a conditional (ifMatch) write was attempted -- the race was exercised, not just re-checked');
    assert.equal(stored(newKey('trip_trip-c.json')), JSON.stringify({ marker: 'c-live-write' }), 'the live write was not clobbered by the sync');
    assert.equal(res.payload.synced, 0, 'the sync did not land; the object was re-evaluated into the newer row');
    assert.equal(stored(oldKey('trip_trip-c.json')), null, 'old copy deleted after re-evaluation');
  } finally {
    globalThis.__saltPutHook = null;
  }
});

test('migrate hardening: copied objects carry the live writers cache settings per namespace', async () => {
  seedMigrateWorld();
  globalThis.__saltPutLog = [];
  const res = await migrate({ action: 'copy' });
  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const byPath = new Map(globalThis.__saltPutLog.map((p) => [p.pathname, p.opts]));
  // api/vipnotes.js writes the notes record with cacheControlMaxAge 0.
  assert.equal(byPath.get(newKey('vipnotes.json')).cacheControlMaxAge, 0, 'notes copy matches the vipnotes writer');
  // The api/trip.js writers (trips, drafts, registry) set no
  // cacheControlMaxAge; the copies must not invent one either.
  assert.equal(byPath.get(newKey('trip_trip-b.json')).cacheControlMaxAge, undefined, 'trip copy matches the trip writer');
  assert.equal(byPath.get(newKey('onboarding-drafts/DRAFT1.json')).cacheControlMaxAge, undefined, 'draft copy matches the draft writer');
  assert.equal(byPath.get(newKey('trip_registry.json')).cacheControlMaxAge, undefined, 'registry copy matches the registry writer');
});

test('migrate hardening: delete-old refuses while the bare tier holds a salted object; status and copy surface it', async () => {
  seedMigrateWorld();
  seed('twize/trip_registry.json', { stray: true });
  const st = await migrate({ action: 'status' });
  assert.equal(st.statusCode, 200, JSON.stringify(st.payload));
  assert.deepEqual(st.payload.bareWarning, ['trip_registry.json'], 'status surfaces the bare-tier object as a blocking warning');
  const cp = await migrate({ action: 'copy' });
  assert.equal(cp.statusCode, 200, JSON.stringify(cp.payload));
  assert.deepEqual(cp.payload.bareWarning, ['trip_registry.json'], 'copy surfaces the bare-tier object as a blocking warning');
  const res = await migrate({ action: 'delete-old' });
  assert.equal(res.statusCode, 409, JSON.stringify(res.payload));
  assert.deepEqual(res.payload.bareBlocked, ['trip_registry.json']);
  assert.ok(stored(oldKey('trip_registry.json')), 'nothing deleted');
  assert.ok(stored(oldKey('trip_trip-a.json')), 'nothing deleted');
});

test('migrate hardening: a listing that hits the page cap with pages remaining fails loudly', async () => {
  seedMigrateWorld();
  globalThis.__saltListHook = () => ({ blobs: [], hasMore: true, cursor: 'more-pages' });
  try {
    const res = await migrate({ action: 'status' });
    assert.equal(res.statusCode, 500, JSON.stringify(res.payload));
    assert.match(res.payload.error, /inventory-incomplete/, 'the failure is the incomplete inventory, not a partial count');
  } finally {
    globalThis.__saltListHook = null;
  }
});
