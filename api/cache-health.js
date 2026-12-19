import { list } from '@vercel/blob';
import { servedSections } from './lib/cache-sections.js';
import { builderSectionNames } from './cron-cache.js';

// The checked section lists are DERIVED from the builder's prompt maps
// (Dec 19, 2026; Claude reply to msg 289) -- never hand-copy them here.
// The hand-copied list this replaces silently missed PARK_SERVICES and
// DINING_CLOSURES: both were built but never health-checked. Exported so
// test/cache-health-sections.test.mjs can pin the derivation.
export const STABLE_SECTIONS = builderSectionNames('park_intel_dl_stable');
export const DYNAMIC_SECTIONS = builderSectionNames('park_intel_dl_dynamic');

// Verdict records live as write-once blobs under twize/verdicts/
// (Dec 2026; Claude msg 228 item 2). Listing the store needs the server
// token, so readers without it (the daily watchdog) read records through
// this endpoint's verdicts mode below: it returns the parsed RECORDS
// ONLY -- never pathnames, never an open listing (the Nov 27, 2026
// debug-listing rule: a listing endpoint has no product purpose).
async function listAllBlobs(prefix) {
  const out = [];
  let cursor;
  do {
    const page = await list(cursor ? { prefix, cursor } : { prefix });
    if (page && Array.isArray(page.blobs)) out.push(...page.blobs);
    cursor = page && page.cursor ? page.cursor : undefined;
  } while (cursor);
  return out;
}

async function verdictRecords(req, res) {
  let days = parseInt((req.query && req.query.days) || '2', 10);
  if (!Number.isFinite(days) || days < 1) days = 2;
  if (days > 7) days = 7;
  const legFilter = (req.query && typeof req.query.leg === 'string') ? req.query.leg : null;
  const records = [];
  try {
    for (let d = 0; d < days; d++) {
      const date = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
      const blobs = await listAllBlobs('twize/verdicts/' + date + '/');
      for (const b of blobs) {
        const parts = String(b.pathname || '').split('/');
        // twize/verdicts/<date>/<leg>/<runId>/<seq>-<kind>.json
        if (parts.length !== 6) continue;
        if (legFilter && parts[3] !== legFilter) continue;
        try {
          const rec = await (await fetch(b.downloadUrl || b.url)).json();
          if (rec && typeof rec === 'object') records.push(rec);
        } catch (e) { /* skip an unreadable record */ }
      }
    }
  } catch (e) {
    console.error('[cache-health] verdicts error:', e.message);
    return res.status(200).json({ verdicts: [], days, error: e.message, checkedAt: new Date().toISOString() });
  }
  records.sort((a, b) => ((a.ts || '') < (b.ts || '') ? -1 : (a.ts || '') > (b.ts || '') ? 1 : 0));
  const capped = records.slice(-1000);
  console.log('[cache-health] verdicts mode: ' + capped.length + ' records over ' + days + ' day(s)');
  return res.status(200).json({ verdicts: capped, days, checkedAt: new Date().toISOString() });
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.query && (req.query.verdicts === '1' || req.query.mode === 'verdicts')) {
    return verdictRecords(req, res);
  }

  const report = {
    stable: { found: false, sectionsPresent: [], sectionsMissing: [], totalSections: 0 },
    dynamic: { found: false, sectionsPresent: [], sectionsMissing: [], totalSections: 0 },
    checkedAt: new Date().toISOString()
  };

  // Check stable blob
  try {
    const { blobs: sb } = await list({ prefix: 'twize/park_intel_dl_stable.json' });
    if (sb && sb.length) {
      const fetchUrl = sb[0].downloadUrl || sb[0].url;
      const stableData = await fetch(fetchUrl).then(r => r.json());
      const sections = servedSections(stableData) || {};
      const keys = Object.keys(sections);
      report.stable.found = true;
      report.stable.sectionsPresent = STABLE_SECTIONS.filter(s => keys.includes(s));
      report.stable.sectionsMissing = STABLE_SECTIONS.filter(s => !keys.includes(s));
      report.stable.totalSections = keys.length;
    } else {
      report.stable.sectionsMissing = [...STABLE_SECTIONS];
    }
  } catch (e) {
    console.error('[cache-health] stable error:', e.message);
    report.stable.sectionsMissing = [...STABLE_SECTIONS];
    report.stable.error = e.message;
  }

  // Check dynamic blob
  try {
    const { blobs: db } = await list({ prefix: 'twize/park_intel_dl_dynamic.json' });
    if (db && db.length) {
      const fetchUrl = db[0].downloadUrl || db[0].url;
      const dynamicData = await fetch(fetchUrl).then(r => r.json());
      const sections = servedSections(dynamicData) || {};
      const keys = Object.keys(sections);
      report.dynamic.found = true;
      report.dynamic.sectionsPresent = DYNAMIC_SECTIONS.filter(s => keys.includes(s));
      report.dynamic.sectionsMissing = DYNAMIC_SECTIONS.filter(s => !keys.includes(s));
      report.dynamic.totalSections = keys.length;
    } else {
      report.dynamic.sectionsMissing = [...DYNAMIC_SECTIONS];
    }
  } catch (e) {
    console.error('[cache-health] dynamic error:', e.message);
    report.dynamic.sectionsMissing = [...DYNAMIC_SECTIONS];
    report.dynamic.error = e.message;
  }

  // Determine status
  const stableOk = report.stable.found && report.stable.sectionsMissing.length === 0;
  const dynamicOk = report.dynamic.found && report.dynamic.sectionsMissing.length === 0;
  const stableFound = report.stable.found;
  const dynamicFound = report.dynamic.found;

  if (stableOk && dynamicOk) {
    report.status = 'healthy';
  } else if (!stableFound || !dynamicFound) {
    report.status = 'failed';
  } else {
    report.status = 'degraded';
  }

  console.log('[cache-health] status:', report.status,
    '| stable:', report.stable.sectionsPresent.length + '/' + STABLE_SECTIONS.length,
    '| dynamic:', report.dynamic.sectionsPresent.length + '/' + DYNAMIC_SECTIONS.length);

  return res.status(200).json(report);
}

export default handler;