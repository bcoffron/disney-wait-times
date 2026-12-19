// Legacy-cache consumer repoint suite (PR-C1, Dec 19, 2026 -- Claude
// msg 285/288 ruling path: raise ceiling -> move consumers to the
// sectioned sources -> retire the legacy keys in a separate PR).
//
// This suite pins the middle step. The consumers verified against live
// main a3eab0f1 were:
//   - app.html warmCachesFromServer(): fetched the legacy park_intel and
//     dining_intel keys into parkIntelCache / diningIntelCache, the AI
//     context strings. setParkIntel / setDiningIntel also wrote back to
//     the legacy server keys via serverCacheSet (a POST api/cache.js has
//     rejected all along -- it requires {data}, the client sends {value}).
//   - api/generateschedule.js buildCacheContext(): preferred
//     dining_intel_dl but fell back to twize/dining_intel.json when the
//     _dl blob was absent.
//   - api/dining.js: same _dl-first, legacy-second fallback.
//
// After the repoint:
//   - the client warms dining_intel_dl (text straight into
//     diningIntelCache) and composes parkIntelCache from the
//     park_intel_dl_stable sections (composeParkIntelFromStable), never
//     requesting the legacy keys; the setters keep their localStorage
//     behavior but make NO server write.
//   - both server consumers read dining_intel_dl only: with the _dl blob
//     absent and the legacy blob present, no DINING_INTEL reaches the
//     generation context and no legacy dining text reaches the dining
//     endpoint's system prompt (fail-before: both did).
//
// Harness mirrors test/generation-held-anchors.test.mjs (inline
// @vercel/blob stub via module.register hooks, global fetch serving the
// blob table, stubFill generation) plus the client-chunk extraction
// idiom from test/cache-force-stale.test.mjs.
//
//   node --test test/cache-repoint.test.mjs
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const blobStubSrc = [
  'export async function list({ prefix } = {}) {',
  '  const table = globalThis.__repointBlobTable || {};',
  '  if (prefix && Object.prototype.hasOwnProperty.call(table, prefix)) {',
  "    return { blobs: [{ url: 'https://blob.test/' + prefix, downloadUrl: 'https://blob.test/' + prefix, pathname: prefix, uploadedAt: '2026-12-01T00:00:00.000Z' }] };",
  '  }',
  '  return { blobs: [] };',
  '}',
  'export async function put() { throw new Error("put not stubbed"); }',
  'export async function del() {}',
].join('\n');

const hooksSrc = [
  'let stubUrl = "";',
  'export async function initialize(data) { stubUrl = data.blob; }',
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier === '@vercel/blob') return { url: stubUrl, shortCircuit: true };",
  '  return nextResolve(specifier, context);',
  '}',
].join('\n');

register('data:text/javascript;base64,' + Buffer.from(hooksSrc).toString('base64'), {
  data: { blob: 'data:text/javascript;base64,' + Buffer.from(blobStubSrc).toString('base64') },
});

process.env.ANTHROPIC_API_KEY = 'suite-key-never-sent';
process.env.ADMIN_KEY = 'suite-admin-key';
process.env.BLOB_PATH_SALT = 'fixture-salt';

// ------------------------------------------------------------ fixtures
const LEGACY_PARK = 'LEGACY PARK GUIDE FIXTURE -- rope drop prose from October.';
const LEGACY_DINING = 'LEGACY DINING FIXTURE -- prose dining summary from the legacy key.';
const DL_DINING = 'DL DINING FIXTURE -- Blue Bayou Restaurant [DL, New Orleans Square] RESV=required';
const ROPE_LONG = 'FIXTURE ROPE DROP ' + 'rope '.repeat(800); // > 2400 chars: exercises the cap
const STABLE = {
  data: {
    sections: {
      LAND_MAP: 'land map fixture',
      WAIT_PATTERNS: '{}',
      ROPE_DROP_STRATEGY: ROPE_LONG,
      LIGHTNING_LANE_STRATEGY: 'FIXTURE LL STRATEGY text',
      DINING_TIMING: 'dining timing fixture',
      CROWD_FLOW: 'FIXTURE CROWD FLOW text',
      PARK_HOP_STRATEGY: 'park hop fixture',
      SHOW_AND_ENTERTAINMENT: 'shows fixture',
      CATALOG: { attractions: [], venues: [] },
    },
  },
};
const DYNAMIC = {
  data: {
    sections: {
      CURRENT_CLOSURES: 'All attractions operating today.',
      CLOSURES: [],
      DINING_CLOSURES: [],
      SHOWS: { shows: [] },
    },
  },
};
const REGISTRY = { BEAU01: { tripId: 'repoint-suite', role: 'admin', status: 'active' } };
const PARK_HOURS = { data: { '2026-12-07': { dl: { open: '08:00', close: '24:00' }, dca: { open: '08:00', close: '22:00' } } } };

function baseTable() {
  return {
    'twize/fixture-salt/trip_registry.json': REGISTRY,
    'twize/park_intel_dl_stable.json': STABLE,
    'twize/park_intel_dl_dynamic.json': DYNAMIC,
    'twize/park_hours_intel.json': PARK_HOURS,
  };
}

// ------------------------------------------------------------ fetch + logs
let anthropicCalls = [];
const logLines = [];
const origLog = console.log;
console.log = (...a) => { logLines.push(a.map(String).join(' ')); };
console.warn = () => {};

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('api.anthropic.com')) {
    anthropicCalls.push(opts && opts.body ? JSON.parse(opts.body) : {});
    return {
      status: 200, ok: true,
      json: async () => ({ content: [{ type: 'text', text: '{"recommendations":[]}' }] }),
    };
  }
  if (u.startsWith('https://blob.test/')) {
    const key = decodeURIComponent(u.slice('https://blob.test/'.length).split('?')[0]);
    const payload = (globalThis.__repointBlobTable || {})[key];
    return { ok: !!payload, status: payload ? 200 : 404, json: async () => payload, text: async () => JSON.stringify(payload || {}) };
  }
  throw new Error('unexpected fetch: ' + u);
};

const genHandler = (await import('../api/generateschedule.js')).default;
const diningHandler = (await import('../api/dining.js')).default;

function mockRes() {
  return {
    code: null, payload: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(o) { this.payload = o; return this; },
    end() { return this; },
  };
}

// ------------------------------------------------------------ generateschedule
let ipCounter = 0;
async function generate() {
  const cfg = {
    location: 'Disneyland',
    days: [{ date: '2026-12-07', park: 'Disneyland', hasLL: true, hasLLMP: true, hasILL: true }],
    groupProfile: { size: 2 },
    ridePreferences: { mustDo: [], wantToDo: [], skip: [] },
    characters: { priority: 'skip', categories: [] },
    dining: { reservations: [], usedVenues: [] },
    reservations: [],
  };
  const req = {
    method: 'POST', url: '/api/generateschedule',
    headers: { 'x-forwarded-for': '10.3.0.' + (++ipCounter), 'content-length': '0' },
    body: {
      prompt: 'Build the day schedule for this group.', scaffold: true, stubFill: true,
      dayIndex: 0, mode: 'setup', maxTokens: 8000, tripCode: 'BEAU01', tripConfig: cfg,
    },
  };
  const res = mockRes();
  const before = logLines.length;
  await genHandler(req, res);
  const sectionsLine = logLines.slice(before).find(l => l.startsWith('cache_sections:')) || '';
  return { res, sections: sectionsLine.replace('cache_sections:', '').split(',').map(s => s.trim()) };
}

test('generateschedule: legacy dining_intel alone no longer feeds DINING_INTEL', async () => {
  globalThis.__repointBlobTable = { ...baseTable(), 'twize/dining_intel.json': { data: LEGACY_DINING, ts: '2026-12-19T08:00:00.000Z' } };
  const { res, sections } = await generate();
  assert.equal(res.code, 200, 'generation still succeeds without the _dl dining blob');
  assert.ok(!sections.includes('DINING_INTEL'), 'DINING_INTEL absent when only the legacy key exists (got: ' + sections.join(',') + ')');
});

test('generateschedule: dining_intel_dl still feeds DINING_INTEL (guard)', async () => {
  globalThis.__repointBlobTable = { ...baseTable(), 'twize/dining_intel_dl.json': { data: DL_DINING }, 'twize/dining_intel.json': { data: LEGACY_DINING } };
  const { res, sections } = await generate();
  assert.equal(res.code, 200);
  assert.ok(sections.includes('DINING_INTEL'), 'DINING_INTEL present from the _dl key');
});

// ------------------------------------------------------------ dining endpoint
async function diningRecs() {
  const req = {
    method: 'POST', url: '/api/dining',
    headers: { 'x-admin-key': 'suite-admin-key', 'x-forwarded-for': '10.4.0.' + (++ipCounter) },
    body: { prompt: 'Where should we eat?', park: 'DL', tripCode: '' },
  };
  const res = mockRes();
  anthropicCalls = [];
  await diningHandler(req, res);
  assert.equal(anthropicCalls.length, 1, 'dining handler reached the model call');
  return anthropicCalls[0].system || '';
}

test('dining endpoint: legacy dining_intel alone no longer reaches the prompt', async () => {
  globalThis.__repointBlobTable = { ...baseTable(), 'twize/dining_intel.json': { data: LEGACY_DINING, ts: '2026-12-19T08:00:00.000Z' } };
  const system = await diningRecs();
  assert.ok(!system.includes('LEGACY DINING FIXTURE'), 'legacy dining text absent from the system prompt');
});

test('dining endpoint: dining_intel_dl still reaches the prompt (guard)', async () => {
  globalThis.__repointBlobTable = { ...baseTable(), 'twize/dining_intel_dl.json': { data: DL_DINING }, 'twize/dining_intel.json': { data: LEGACY_DINING } };
  const system = await diningRecs();
  assert.ok(system.includes('DL DINING FIXTURE'), '_dl dining text present in the system prompt');
  assert.ok(!system.includes('LEGACY DINING FIXTURE'), 'legacy text not used when _dl exists');
});

// ------------------------------------------------------------ client (app.html)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'app.html'), 'utf8');

function extractChunk(src) {
  const start = src.indexOf('var PARK_INTEL_DAYS');
  assert.ok(start !== -1, 'cache block start found');
  const sig = 'function setDiningIntel';
  const fnStart = src.indexOf(sig, start);
  assert.ok(fnStart !== -1, 'setDiningIntel found');
  let depth = 0;
  let j = src.indexOf('{', fnStart);
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}

function makeClient() {
  const requested = [];   // {key, method}
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  const apiData = {
    park_intel: LEGACY_PARK,
    dining_intel: LEGACY_DINING,
    dining_intel_dl: DL_DINING,
    events_intel: 'EVENTS FIXTURE',
    park_hours_intel: { '2026-12-07': { dl: { open: '08:00', close: '24:00' } } },
    park_intel_dl_stable: STABLE.data,
  };
  const fakeFetch = async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    const m = u.match(/key=([a-z0-9_]+)/);
    requested.push({ key: m ? m[1] : null, method });
    return { json: async () => ({ hit: true, data: apiData[m[1]], ts: '2026-12-19T00:00:00.000Z', ok: true }) };
  };
  const quietConsole = { log() {}, warn() {}, error() {} };
  const factory = new Function('window', 'localStorage', 'fetch', 'console', 'SYNC_BASE',
    extractChunk(APP_SRC) +
    '\nreturn { warmCachesFromServer, setParkIntel, setDiningIntel, getParkIntel, getDiningIntel,' +
    ' get parkIntelCache(){return parkIntelCache;}, get diningIntelCache(){return diningIntelCache;} };');
  const client = factory({}, localStorage, fakeFetch, quietConsole, 'https://sync.test');
  return { client, requested, store };
}

test('client warm: legacy keys are never requested; context comes from the sectioned sources', async () => {
  const { client, requested } = makeClient();
  client.warmCachesFromServer();
  await new Promise(r => setTimeout(r, 25));
  const keys = requested.filter(r => r.method === 'GET').map(r => r.key);
  assert.ok(!keys.includes('park_intel'), 'park_intel not requested (got: ' + keys.join(',') + ')');
  assert.ok(!keys.includes('dining_intel'), 'dining_intel not requested (got: ' + keys.join(',') + ')');
  assert.ok(keys.includes('dining_intel_dl'), 'dining_intel_dl requested');
  assert.ok(keys.includes('park_intel_dl_stable'), 'park_intel_dl_stable requested');
  assert.equal(client.diningIntelCache, DL_DINING, 'dining context is the _dl text');
  assert.ok(typeof client.parkIntelCache === 'string' && client.parkIntelCache.length > 0, 'park context composed');
  assert.ok(client.parkIntelCache.startsWith('=== ROPE_DROP_STRATEGY ==='), 'composition leads with rope drop');
  assert.ok(client.parkIntelCache.includes('FIXTURE LL STRATEGY'), 'composition carries the LL section');
  assert.ok(client.parkIntelCache.includes('FIXTURE CROWD FLOW'), 'composition carries crowd flow');
  assert.ok(!client.parkIntelCache.includes('LEGACY PARK GUIDE'), 'legacy park text is gone');
  const ropePart = client.parkIntelCache.split('=== ROPE_DROP_STRATEGY ===\n')[1].split('\n\n=== ')[0];
  assert.equal(ropePart.length, 2400, 'rope drop section capped at 2400 chars');
  assert.equal(requested.filter(r => r.method === 'POST').length, 0, 'no server cache writes during warm');
});

test('client setters: localStorage kept, server write-back to the legacy keys gone', async () => {
  const { client, requested, store } = makeClient();
  client.setParkIntel('PARK X');
  client.setDiningIntel('DINING Y');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(client.parkIntelCache, 'PARK X');
  assert.equal(client.diningIntelCache, 'DINING Y');
  assert.equal(store.get('park_intel'), 'PARK X', 'localStorage park_intel still written');
  assert.equal(store.get('dining_intel'), 'DINING Y', 'localStorage dining_intel still written');
  assert.equal(requested.filter(r => r.method === 'POST').length, 0, 'setters make no server POST');
});

origLog('[cache-repoint] suite loaded');
