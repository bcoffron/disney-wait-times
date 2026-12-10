// api/salt-migrate.js - BLOB_PATH_SALT rotation tooling (one-shot).
//
// Rotating the salt that guards the trip-data blob paths (registry,
// per-trip blobs, onboarding drafts, the shared VIP notes record) is a
// data migration, not just an env change: every object written under
// the old segment has to exist under the new one before the old copies
// can go away, and no write may be lost on the way. The rotation runs
// in phases, each an authenticated POST to this endpoint:
//
//   { action: 'status' }     Counts per namespace under each salt tier
//                            (incoming / current / bare). No pathnames,
//                            no salt values, ever.
//   { action: 'copy' }       Copy every object under the CURRENT salt
//                            to the INCOMING salt's path, ONLY where
//                            nothing exists at the new path yet. Safe
//                            because writers switch to the new paths
//                            the moment the incoming salt is set (see
//                            api/lib/salt-paths.js): anything already
//                            at a new path is a post-flip write and is
//                            never overwritten. Idempotent.
//   { action: 'delete-old' } Final sync + delete. Refuses while any
//                            old object has no counterpart at the new
//                            path. A counterpart OLDER than the old
//                            object (a write that landed on the old
//                            path in the switchover window) is first
//                            re-copied over, so deletion can never
//                            discard the freshest copy. Only then are
//                            the old-path blobs deleted.
//
// Hardening (Claude msg 237 ruling, after the external safety review):
// the copy phase FAILS CLOSED. A storage write error is never counted
// as "already present" on its own: the destination is re-evaluated and
// accepted only when it provably holds the source bytes or something
// newer; every landed copy is hash-verified before it is counted.
// Delete-old decides per object from content hashes (the destination
// holds the old bytes, or something newer, or it is synced under an
// ETag precondition and re-verified), refuses on any missing
// counterpart, and refuses while the bare tier holds any salted
// object. Listings that cannot be completed fail loudly instead of
// silently truncating. Failures are recorded as namespace-relative
// names plus a sanitized error class -- never a salt value, a full
// URL, or a credential.
//
// Auth: the x-admin-key header must match ADMIN_KEY or the
// BLOG_AGENT_TOKEN agent bearer (constant-time compare, the blog-save
// pattern), so reviewed agent tooling can drive the phases. Every
// outcome logs its auth kind and counts only -- never a key, a salt
// value, or a salted pathname.
//
// This endpoint exists for the rotation only. When the rotation is
// verified complete it is REMOVED, together with the transition read
// fallback in api/lib/salt-paths.js and the BLOB_PATH_SALT_NEXT
// variable.
import * as blobSdk from '@vercel/blob';
import { put, list, del } from '@vercel/blob';
import { timingSafeEqual, createHash } from 'node:crypto';

const SALT = (process.env.BLOB_PATH_SALT || '').trim();
const SALT_NEXT = (process.env.BLOB_PATH_SALT_NEXT || '').trim();

const prefixFor = (salt) => salt ? ('twize/' + salt + '/') : 'twize/';

function namespaceOf(rel) {
  if (rel === 'trip_registry.json') return 'registry';
  if (rel === 'vipnotes.json') return 'notes';
  if (rel.startsWith('onboarding-drafts/')) return 'drafts';
  if (/^trip_[^/]+\.json$/.test(rel)) return 'trips';
  return null; // not a salted-namespace object; never touched
}

// The copy/sync writes must carry the SAME cache settings as the live
// writers, per namespace (Claude msg 237 amendment (c)): trips and the
// registry are read through their CDN URLs, so a copy written with a
// different cache lifetime could leave stale bytes being served after
// the next edit -- indistinguishable from data loss. The writers:
// api/vipnotes.js writes with cacheControlMaxAge 0; the trip.js writers
// (registry, trip blobs, drafts) set no cacheControlMaxAge at all.
function cacheOptsFor(ns) {
  return ns === 'notes' ? { cacheControlMaxAge: 0 } : {};
}

class InventoryError extends Error {}

async function listAll(prefix) {
  const out = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const r = await list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    out.push(...(r.blobs || []));
    if (!r.hasMore) return out;
    if (!r.cursor) throw new InventoryError('listing reports more pages but returned no cursor');
    cursor = r.cursor;
  }
  throw new InventoryError('listing exceeded the page cap with more pages remaining');
}

// Newest blob per namespace-relative name under a prefix.
async function newestByName(prefix) {
  const map = new Map();
  for (const b of await listAll(prefix)) {
    const rel = b.pathname.slice(prefix.length);
    if (!namespaceOf(rel)) continue;
    const prev = map.get(rel);
    if (!prev || new Date(b.uploadedAt) > new Date(prev.uploadedAt)) map.set(rel, b);
  }
  return map;
}

function countsOf(nameMap) {
  const counts = { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 };
  for (const rel of nameMap.keys()) {
    counts[namespaceOf(rel)] += 1;
    counts.total += 1;
  }
  return counts;
}

function emptyCounts() {
  return { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 };
}

function sha256Hex(bytes) {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

async function fetchBytes(blob) {
  const r = await fetch(blob.downloadUrl || blob.url, { cache: 'no-store' });
  if (!r.ok) throw new Error('blob fetch failed (' + r.status + ')');
  return r.arrayBuffer();
}

// The SDK's error classes set no distinguishing .name; detect the
// precondition failure by instanceof where the class is exported (the
// registry-guard pattern in api/trip.js), with a message fallback for
// stubs that do not export it.
function isPreconditionFailed(e) {
  const C = blobSdk && blobSdk.BlobPreconditionFailedError;
  if (typeof C === 'function' && e instanceof C) return true;
  return /precondition|etag/i.test(String((e && e.message) || ''));
}

// Coarse, leak-free classification of a storage failure: the class is
// safe to return and log (no message text, no URLs, no salt values).
function errorClass(e) {
  if (e && e.cls) return e.cls;
  if (e instanceof InventoryError) return 'inventory-incomplete';
  if (isPreconditionFailed(e)) return 'precondition-failed';
  const m = String((e && e.message) || '');
  if (/already exists/i.test(m)) return 'already-exists';
  if (/rate|too many requests|\b429\b/i.test(m)) return 'rate-limited';
  if (/unauthor|forbidden|access denied|invalid token|credential|\b401\b|\b403\b/i.test(m)) return 'access-denied';
  if (/suspend/i.test(m)) return 'store-suspended';
  if (/network|fetch failed|timeout|timed out|econn|socket/i.test(m)) return 'network';
  return 'unknown';
}

function taggedError(cls, message) {
  const e = new Error(message);
  e.cls = cls;
  return e;
}

// The duplicate-acceptance test (Claude msg 237 amendment (a)): a
// destination is an acceptable stand-in for the source only when it
// holds the source bytes ('identical') or something written after the
// source ('newer' -- a post-flip live write that superseded it).
// Anything else ('conflict') must not be silently accepted.
async function acceptanceOf(dest, srcBlob, srcHash) {
  if (new Date(dest.uploadedAt) > new Date(srcBlob.uploadedAt)) return 'newer';
  const destBytes = await fetchBytes(dest);
  if (sha256Hex(destBytes) === srcHash) return 'identical';
  return 'conflict';
}

function authKind(req) {
  const sent = (req.headers['x-admin-key'] || '');
  if (!sent) return null;
  const presented = Buffer.from(String(sent));
  for (const [kind, envName] of [['admin', 'ADMIN_KEY'], ['agent', 'BLOG_AGENT_TOKEN']]) {
    const raw = process.env[envName];
    if (!raw) continue;
    const expected = Buffer.from(raw);
    if (presented.length === expected.length && timingSafeEqual(presented, expected)) return kind;
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const kind = authKind(req);
  if (!kind) {
    console.warn('[SECURITY] salt-migrate auth failed', { ip: (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown' });
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const action = (body && body.action) || '';

  try {
    if (action === 'status') {
      const tiers = {};
      if (SALT_NEXT) tiers.next = countsOf(await newestByName(prefixFor(SALT_NEXT)));
      if (SALT) tiers.current = countsOf(await newestByName(prefixFor(SALT)));
      const bareMap = await newestByName(prefixFor(''));
      tiers.bare = countsOf(bareMap);
      const bareWarning = [...bareMap.keys()];
      const writeTier = SALT_NEXT ? 'next' : (SALT ? 'current' : 'bare');
      console.log('[salt-migrate] status auth=' + kind + ' writeTier=' + writeTier + ' ' + JSON.stringify(tiers) + ' bareWarning=' + bareWarning.length);
      return res.status(200).json({ ok: true, nextConfigured: !!SALT_NEXT, writeTier, tiers, bareWarning });
    }

    if (action === 'copy') {
      if (!SALT_NEXT || SALT_NEXT === SALT) {
        return res.status(409).json({ error: 'No distinct incoming salt configured; nothing to copy to.' });
      }
      const bareWarning = [...(await newestByName(prefixFor(''))).keys()];
      if (!SALT) {
        return res.status(200).json({ ok: true, copied: emptyCounts(), alreadyPresent: emptyCounts(), bareWarning });
      }
      const oldMap = await newestByName(prefixFor(SALT));
      const newMap = await newestByName(prefixFor(SALT_NEXT));
      const copied = emptyCounts();
      const alreadyPresent = emptyCounts();
      const failures = [];
      // Registry last: it is the index the other objects are reached
      // through, so it lands after everything it can name. (Readers
      // dual-read throughout, so this ordering is belt-and-braces.)
      const order = { trips: 0, drafts: 1, notes: 2, registry: 3 };
      const entries = [...oldMap.entries()].sort((a, b) => order[namespaceOf(a[0])] - order[namespaceOf(b[0])]);
      for (const [rel, blob] of entries) {
        const ns = namespaceOf(rel);
        const srcBytes = await fetchBytes(blob);
        const srcHash = sha256Hex(srcBytes);
        const dest = newMap.get(rel);
        if (dest) {
          const verdict = await acceptanceOf(dest, blob, srcHash);
          if (verdict === 'conflict') {
            failures.push({ name: rel, errorClass: 'content-conflict' });
            break;
          }
          alreadyPresent[ns] += 1; alreadyPresent.total += 1;
          continue;
        }
        let putError = null;
        try {
          const written = await put(prefixFor(SALT_NEXT) + rel, srcBytes, {
            access: 'public',
            allowOverwrite: false,
            addRandomSuffix: false,
            contentType: blob.contentType || 'application/json',
            ...cacheOptsFor(ns)
          });
          // Counted only once the landed bytes verify against the source.
          const landedBytes = await fetchBytes(written);
          if (sha256Hex(landedBytes) !== srcHash) {
            failures.push({ name: rel, errorClass: 'verify-mismatch' });
            break;
          }
          copied[ns] += 1; copied.total += 1;
        } catch (e) {
          putError = e;
        }
        if (putError) {
          // Fail closed: an error is never counted as "already
          // present" on its own. Re-evaluate the destination once --
          // the write may have landed despite the error, or a live
          // writer may have created the object in the meantime (the
          // genuine copy-if-absent race). Only a destination that
          // passes the acceptance test is counted; anything else is a
          // recorded failure and aborts the phase.
          const freshDest = (await newestByName(prefixFor(SALT_NEXT))).get(rel);
          let recovered = false;
          if (freshDest) {
            const verdict = await acceptanceOf(freshDest, blob, srcHash);
            if (verdict === 'identical') { copied[ns] += 1; copied.total += 1; recovered = true; }
            else if (verdict === 'newer') { alreadyPresent[ns] += 1; alreadyPresent.total += 1; recovered = true; }
          }
          if (!recovered) {
            failures.push({ name: rel, errorClass: errorClass(putError) });
            break;
          }
        }
      }
      if (failures.length) {
        console.error('[salt-migrate] copy aborted auth=' + kind + ' failures=' + JSON.stringify(failures) + ' copied=' + JSON.stringify(copied) + ' alreadyPresent=' + JSON.stringify(alreadyPresent));
        return res.status(500).json({ ok: false, error: 'Copy aborted: a storage write failed and was not verified. Nothing was counted on an unverified write.', failures, copied, alreadyPresent, bareWarning });
      }
      console.log('[salt-migrate] copy auth=' + kind + ' copied=' + JSON.stringify(copied) + ' alreadyPresent=' + JSON.stringify(alreadyPresent) + ' bareWarning=' + bareWarning.length);
      return res.status(200).json({ ok: true, copied, alreadyPresent, bareWarning });
    }

    if (action === 'delete-old') {
      if (!SALT_NEXT || SALT_NEXT === SALT || !SALT) {
        return res.status(409).json({ error: 'Refusing: deletion requires a distinct incoming salt in place and a current salt to retire.' });
      }
      const bareBlocked = [...(await newestByName(prefixFor(''))).keys()];
      if (bareBlocked.length) {
        console.warn('[salt-migrate] delete-old refused auth=' + kind + ' bareBlocked=' + bareBlocked.length);
        return res.status(409).json({ error: 'Refusing: the bare tier still holds salted-namespace objects; reconcile them before deletion.', bareBlocked });
      }
      // Fresh inventories, taken immediately before acting.
      const oldMap = await newestByName(prefixFor(SALT));
      const newMap = await newestByName(prefixFor(SALT_NEXT));
      // Phase 1: decide every object before touching anything.
      //   destination missing            -> block the whole phase
      //   destination hash == old hash   -> delete old
      //   destination newer than old     -> delete old (superseded)
      //   destination older, hash differs-> straggler: sync, then delete
      const blocked = [];
      const plan = [];
      for (const [rel, blob] of oldMap.entries()) {
        const dest = newMap.get(rel);
        if (!dest) { blocked.push(rel); continue; }
        const oldBytes = await fetchBytes(blob);
        const oldHash = sha256Hex(oldBytes);
        const destBytes = await fetchBytes(dest);
        if (sha256Hex(destBytes) === oldHash || new Date(dest.uploadedAt) > new Date(blob.uploadedAt)) {
          plan.push({ rel, blob, sync: null });
        } else {
          plan.push({ rel, blob, sync: { bytes: oldBytes, hash: oldHash, etag: dest.etag || null } });
        }
      }
      if (blocked.length) {
        console.warn('[salt-migrate] delete-old refused auth=' + kind + ' missing=' + blocked.length);
        return res.status(409).json({ error: 'Migration incomplete: objects with no new-path counterpart remain.', missing: blocked, blocked });
      }
      // Phase 2: straggler syncs. Each overwrite is conditional on the
      // ETag observed at decision time -- the one place an overwrite
      // happens, and the one place a check-then-write race would lose
      // data (Claude msg 237 amendment (b)). The sync NEVER creates a
      // missing object: a vanished destination blocks the phase, and
      // no deletion has happened yet at this point.
      let synced = 0;
      for (const item of plan) {
        if (!item.sync) continue;
        const ns = namespaceOf(item.rel);
        try {
          await put(prefixFor(SALT_NEXT) + item.rel, item.sync.bytes, {
            access: 'public',
            allowOverwrite: true,
            addRandomSuffix: false,
            contentType: item.blob.contentType || 'application/json',
            ...(item.sync.etag ? { ifMatch: item.sync.etag } : {}),
            ...cacheOptsFor(ns)
          });
        } catch (e) {
          if (!isPreconditionFailed(e)) throw e;
          // A write landed between the observation and the overwrite.
          // Re-evaluate the object once against fresh state: it should
          // now hold the old bytes or something newer. Anything else
          // blocks the phase (still nothing deleted).
          const nowDest = (await newestByName(prefixFor(SALT_NEXT))).get(item.rel);
          let superseded = false;
          if (nowDest) {
            if (new Date(nowDest.uploadedAt) > new Date(item.blob.uploadedAt)) superseded = true;
            else if (sha256Hex(await fetchBytes(nowDest)) === item.sync.hash) superseded = true;
          }
          if (!superseded) {
            console.warn('[salt-migrate] delete-old refused auth=' + kind + ' blockedAfterRace=' + item.rel);
            return res.status(409).json({ error: 'Migration blocked: a counterpart changed during the sync and could not be reconciled.', missing: [item.rel], blocked: [item.rel] });
          }
          continue; // superseded by the racing write: not counted as synced
        }
        const landed = (await newestByName(prefixFor(SALT_NEXT))).get(item.rel);
        if (!landed || sha256Hex(await fetchBytes(landed)) !== item.sync.hash) {
          throw taggedError('verify-mismatch', 'sync verification failed for a ' + ns + ' object');
        }
        synced += 1;
      }
      // Phase 3: deletions, only with an empty block list and every
      // sync verified.
      const deleted = emptyCounts();
      const urls = [];
      for (const item of plan) {
        urls.push(item.blob.url);
        deleted[namespaceOf(item.rel)] += 1;
        deleted.total += 1;
      }
      if (urls.length) await del(urls);
      console.log('[salt-migrate] delete-old auth=' + kind + ' synced=' + synced + ' deleted=' + JSON.stringify(deleted));
      return res.status(200).json({ ok: true, synced, deleted });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    const cls = errorClass(e);
    console.error('[salt-migrate] ' + action + ' failed class=' + cls);
    return res.status(500).json({ error: 'salt-migrate ' + (action || 'request') + ' failed (' + cls + ')' });
  }
}
