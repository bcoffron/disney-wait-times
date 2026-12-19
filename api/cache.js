import { put, list } from '@vercel/blob';
import { cacheResponseData, servedSection } from './lib/cache-sections.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

// VALID_KEYS - two-cache architecture
// Legacy keys kept for backwards compatibility
// New architecture: park_intel_dl_stable (12-section stable), park_intel_dl_dynamic (4-section dynamic)
const VALID_KEYS = [
  'park_intel',
  'dining_intel',
  'dining_intel_dl',
  'dining_intel_wdw',
  'events_intel',
  'park_hours_intel',
  'character_intel',
  'photo_ops',
  'park_intel_dl_stable',
  'park_intel_dl_dynamic',
  'park_intel_wdw_stable',
  'park_intel_wdw_dynamic'
];

// Extract a named section from parsed cache data
export function getCacheSection(cacheData, sectionName) {
  // Delegates to the ONE shared accessor (api/lib/cache-sections.js,
  // Claude msg 290). This export is kept for compatibility; new code
  // imports the lib directly. (This function previously had zero
  // callers — see the served-shape audit.)
  const v = servedSection(cacheData, sectionName);
  if (v !== undefined) return v;
  // Legacy format: flat object
  if (cacheData && cacheData[sectionName] !== undefined) return cacheData[sectionName];
  return null;
}

export default async function handler(req, res) {
  Object.entries(CORS).forEach(([k,v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') return res.status(200).end();

  const key = req.query.key;

  if (!key || !VALID_KEYS.includes(key)) {
    return res.status(400).json({ error: 'Invalid key' });
  }

  // GET - read from blob store (supports both legacy and new format)
  if (req.method === 'GET') {
    try {
      const prefix = 'twize/' + key + '.json';
      const { blobs } = await list({ prefix });
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matchRe = new RegExp('^twize/' + escaped + '-[a-zA-Z0-9]+\\.json$');
      const matches = (blobs || []).filter(b => b.pathname === prefix || matchRe.test(b.pathname));
      if (matches.length === 0) return res.json({ hit: false });
      const blob = matches.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
      const fetchUrl = blob.downloadUrl || blob.url;
      const dataResp = await fetch(fetchUrl);
      if (!dataResp.ok) return res.json({ hit: false });
      const text = await dataResp.text();
      const parsed = JSON.parse(text);
      
      // Support both formats:
      // Legacy: { data: ..., ts: ... }
      // New two-cache: { built_at: ..., sections: {...}, ... }
      // The response shaping is api/lib/cache-sections.js's
      // cacheResponseData — the served-shape test (msg 290) exercises
      // this exact code, not a copy of it.
      const responseData = cacheResponseData(parsed);
      if (parsed.data !== undefined) {
        // Legacy format
        return res.json({ hit: true, data: responseData, ts: parsed.ts });
      } else {
        // New format - return whole parsed object as data
        return res.json({ hit: true, data: responseData, ts: parsed.built_at || parsed.last_updated });
      }
    } catch(e) {
      return res.json({ hit: false, error: e.message });
    }
  }

  // POST - write to blob store
  if (req.method === 'POST') {
    const adminKey = (req.headers['x-admin-key'] || req.headers['authorization'] || '').replace('Bearer ','');
    const validAdmin = !!process.env.ADMIN_KEY && adminKey.toLowerCase() === process.env.ADMIN_KEY.toLowerCase();
    const validCron = !!process.env.CRON_SECRET && adminKey === process.env.CRON_SECRET;
    if (!validAdmin && !validCron) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
      const { data, ts } = req.body;
      if (!data) return res.status(400).json({ error: 'Missing data' });
      const payload = JSON.stringify({ data, ts: ts || new Date().toISOString() });
      await put('twize/' + key + '.json', payload, {
        access: 'public',
        addRandomSuffix: false, allowOverwrite: true,
        contentType: 'application/json'
      });
      return res.json({ ok: true, key, length: payload.length });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
