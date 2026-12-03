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
import { put, list, del } from '@vercel/blob';
import { timingSafeEqual } from 'node:crypto';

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

async function listAll(prefix) {
  const out = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const r = await list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const blobs = r.blobs || [];
    out.push(...blobs);
    if (!r.hasMore || !r.cursor) break;
    cursor = r.cursor;
  }
  return out;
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
      tiers.bare = countsOf(await newestByName(prefixFor('')));
      const writeTier = SALT_NEXT ? 'next' : (SALT ? 'current' : 'bare');
      console.log('[salt-migrate] status auth=' + kind + ' writeTier=' + writeTier + ' ' + JSON.stringify(tiers));
      return res.status(200).json({ ok: true, nextConfigured: !!SALT_NEXT, writeTier, tiers });
    }

    if (action === 'copy') {
      if (!SALT_NEXT || SALT_NEXT === SALT) {
        return res.status(409).json({ error: 'No distinct incoming salt configured; nothing to copy to.' });
      }
      if (!SALT) {
        return res.status(200).json({ ok: true, copied: { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 }, alreadyPresent: { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 } });
      }
      const oldMap = await newestByName(prefixFor(SALT));
      const newMap = await newestByName(prefixFor(SALT_NEXT));
      const copied = { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 };
      const alreadyPresent = { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 };
      // Registry last: it is the index the other objects are reached
      // through, so it lands after everything it can name. (Readers
      // dual-read throughout, so this ordering is belt-and-braces.)
      const order = { trips: 0, drafts: 1, notes: 2, registry: 3 };
      const entries = [...oldMap.entries()].sort((a, b) => order[namespaceOf(a[0])] - order[namespaceOf(b[0])]);
      for (const [rel, blob] of entries) {
        const ns = namespaceOf(rel);
        if (newMap.has(rel)) { alreadyPresent[ns] += 1; alreadyPresent.total += 1; continue; }
        const r = await fetch(blob.downloadUrl || blob.url, { cache: 'no-store' });
        if (!r.ok) throw new Error('copy source fetch failed (' + r.status + ') for a ' + ns + ' object');
        const bytes = await r.arrayBuffer();
        try {
          await put(prefixFor(SALT_NEXT) + rel, bytes, {
            access: 'public',
            allowOverwrite: false,
            addRandomSuffix: false,
            contentType: blob.contentType || 'application/json'
          });
          copied[ns] += 1; copied.total += 1;
        } catch (e) {
          // Lost a race with a live writer: the object exists at the
          // new path now, which is exactly the copy-if-absent outcome.
          alreadyPresent[ns] += 1; alreadyPresent.total += 1;
        }
      }
      console.log('[salt-migrate] copy auth=' + kind + ' copied=' + JSON.stringify(copied) + ' alreadyPresent=' + JSON.stringify(alreadyPresent));
      return res.status(200).json({ ok: true, copied, alreadyPresent });
    }

    if (action === 'delete-old') {
      if (!SALT_NEXT || SALT_NEXT === SALT || !SALT) {
        return res.status(409).json({ error: 'Refusing: deletion requires a distinct incoming salt in place and a current salt to retire.' });
      }
      const oldMap = await newestByName(prefixFor(SALT));
      const newMap = await newestByName(prefixFor(SALT_NEXT));
      const missing = [...oldMap.keys()].filter((rel) => !newMap.has(rel));
      if (missing.length) {
        console.warn('[salt-migrate] delete-old refused auth=' + kind + ' missing=' + missing.length);
        return res.status(409).json({ error: 'Migration incomplete: objects with no new-path counterpart remain.', missing });
      }
      let synced = 0;
      const deleted = { registry: 0, notes: 0, trips: 0, drafts: 0, total: 0 };
      const urls = [];
      for (const [rel, blob] of oldMap.entries()) {
        const target = newMap.get(rel);
        if (new Date(blob.uploadedAt) > new Date(target.uploadedAt)) {
          const r = await fetch(blob.downloadUrl || blob.url, { cache: 'no-store' });
          if (!r.ok) throw new Error('sync source fetch failed (' + r.status + ') for a ' + namespaceOf(rel) + ' object');
          const bytes = await r.arrayBuffer();
          await put(prefixFor(SALT_NEXT) + rel, bytes, {
            access: 'public',
            allowOverwrite: true,
            addRandomSuffix: false,
            contentType: blob.contentType || 'application/json'
          });
          synced += 1;
        }
        urls.push(blob.url);
        deleted[namespaceOf(rel)] += 1;
        deleted.total += 1;
      }
      if (urls.length) await del(urls);
      console.log('[salt-migrate] delete-old auth=' + kind + ' synced=' + synced + ' deleted=' + JSON.stringify(deleted));
      return res.status(200).json({ ok: true, synced, deleted });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[salt-migrate] ' + action + ' failed:', e.message);
    return res.status(500).json({ error: e.message });
  }
}
