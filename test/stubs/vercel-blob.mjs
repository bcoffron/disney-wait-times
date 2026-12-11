// In-memory stub for @vercel/blob, used only by the tests.
// State lives on globalThis so the test file can seed blobs and inspect
// del() and put() calls: globalThis.__blobState = { blobs: Map,
// delCalls: [], putCalls: [] }. putCalls records every put's pathname
// (Claude msg 241: "pin 'no write happened'" -- a rejected build must
// show ZERO puts to the stored key, not merely unchanged bytes, since
// a rewrite with identical bytes still bumps uploadedAt). Suites that
// reset __blobState without putCalls are tolerated: put() initializes
// the array lazily.
//
// ETag model (the registry-guard suite's inline stub is the house
// model for conditional writes; this stub now mirrors it): every put
// assigns a fresh etag, list() results carry it (stored entries hold
// the field), put honors ifMatch with a BlobPreconditionFailedError,
// and allowOverwrite:false is create-only. A one-shot interference
// hook mirrors the guard stub's: a test may arm
// __blobState.putInterference = async (pathname) => {...}; it is
// cleared, then run before the write checks, letting a test land a
// "concurrent" write between the caller's read and its conditional
// write. Suites that never pass these options or arm the hook are
// unaffected.
export class BlobPreconditionFailedError extends Error {
  constructor() { super('Vercel Blob: Precondition failed: ETag mismatch.'); this.name = 'BlobPreconditionFailedError'; }
}
let etagSeq = 0;
function freshEtag() { etagSeq += 1; return 'etag-' + etagSeq; }

function state() {
  if (!globalThis.__blobState) {
    globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [] };
  }
  return globalThis.__blobState;
}

export async function list({ prefix } = {}) {
  const st = state();
  // Fault hook (registry-snapshot suite): a test may arm a per-prefix
  // list failure via __blobState.listFaults = Map<prefix, Error>. The
  // armed error is thrown when list() is called with exactly that
  // prefix; other prefixes are unaffected. Suites that never set
  // listFaults are unaffected.
  if (st.listFaults && prefix !== undefined && st.listFaults.has(prefix)) throw st.listFaults.get(prefix);
  const all = Array.from(st.blobs.values());
  const blobs = prefix ? all.filter(function (b) { return b.pathname.startsWith(prefix); }) : all;
  return { blobs };
}

export async function put(pathname, body, opts = {}) {
  const st = state();
  if (!Array.isArray(st.putCalls)) st.putCalls = [];
  st.putCalls.push(pathname);
  // One-shot interference hook (registry-guard model): cleared before
  // it runs, so a write the hook itself lands does not re-enter it.
  if (st.putInterference) {
    const f = st.putInterference;
    st.putInterference = null;
    await f(pathname);
  }
  // Fault hook (registry-snapshot suite): a test may arm a per-pathname
  // put failure via __blobState.putFaults = Map<pathname, Error>. The
  // call is recorded above, then the armed error is thrown and nothing
  // is stored. Suites that never set putFaults are unaffected.
  if (st.putFaults && st.putFaults.has(pathname)) throw st.putFaults.get(pathname);
  if (opts && opts.ifMatch !== undefined) {
    const cur = st.blobs.get(pathname);
    if (!cur || cur.etag !== opts.ifMatch) throw new BlobPreconditionFailedError();
  }
  if (opts && opts.allowOverwrite === false && st.blobs.has(pathname)) throw new Error('blob already exists');
  const url = 'https://blob.test/' + pathname;
  const etag = freshEtag();
  // Retain the body (item34): handlers like cron-cache read back what they
  // wrote (verdict record, freshness checks) through fetch(downloadUrl), so
  // the stub keeps the stored bytes alongside the metadata it always kept.
  st.blobs.set(pathname, { pathname, url, downloadUrl: url, size: body ? body.length : 0, body: body != null ? String(body) : null, uploadedAt: new Date().toISOString(), etag });
  return { url, pathname, etag };
}

export async function del(url) {
  const st = state();
  st.delCalls.push(url);
  // Fault hook (registry-snapshot suite): a test may arm a per-URL
  // delete failure via __blobState.delFaults = Map<url, Error>. The
  // call is recorded above, then the armed error is thrown and
  // nothing is deleted. Suites that never set delFaults are
  // unaffected.
  if (st.delFaults && st.delFaults.has(url)) throw st.delFaults.get(url);
  for (const [k, b] of st.blobs) {
    if (b.url === url) st.blobs.delete(k);
  }
}
