// In-memory stub for @vercel/blob, used only by the tests.
// State lives on globalThis so the test file can seed blobs and inspect
// del() and put() calls: globalThis.__blobState = { blobs: Map,
// delCalls: [], putCalls: [] }. putCalls records every put's pathname
// (Claude msg 241: "pin 'no write happened'" -- a rejected build must
// show ZERO puts to the stored key, not merely unchanged bytes, since
// a rewrite with identical bytes still bumps uploadedAt). Suites that
// reset __blobState without putCalls are tolerated: put() initializes
// the array lazily.
function state() {
  if (!globalThis.__blobState) {
    globalThis.__blobState = { blobs: new Map(), delCalls: [], putCalls: [] };
  }
  return globalThis.__blobState;
}

export async function list({ prefix } = {}) {
  const st = state();
  const all = Array.from(st.blobs.values());
  const blobs = prefix ? all.filter(function (b) { return b.pathname.startsWith(prefix); }) : all;
  return { blobs };
}

export async function put(pathname, body) {
  const st = state();
  if (!Array.isArray(st.putCalls)) st.putCalls = [];
  st.putCalls.push(pathname);
  // Fault hook (registry-snapshot suite): a test may arm a per-pathname
  // put failure via __blobState.putFaults = Map<pathname, Error>. The
  // call is recorded above, then the armed error is thrown and nothing
  // is stored. Suites that never set putFaults are unaffected.
  if (st.putFaults && st.putFaults.has(pathname)) throw st.putFaults.get(pathname);
  const url = 'https://blob.test/' + pathname;
  // Retain the body (item34): handlers like cron-cache read back what they
  // wrote (verdict record, freshness checks) through fetch(downloadUrl), so
  // the stub keeps the stored bytes alongside the metadata it always kept.
  st.blobs.set(pathname, { pathname, url, downloadUrl: url, size: body ? body.length : 0, body: body != null ? String(body) : null, uploadedAt: new Date().toISOString() });
  return { url, pathname };
}

export async function del(url) {
  const st = state();
  st.delCalls.push(url);
  for (const [k, b] of st.blobs) {
    if (b.url === url) st.blobs.delete(k);
  }
}
