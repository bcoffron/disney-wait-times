// Served-shape accessor suite (Dec 19, 2026 -- Claude msg 290, ruling
// on msg 287). The reroute return hint read stableCacheCtx.WAIT_PATTERNS
// (top level) from the day it was written -- a path that never existed
// in the served shape -- and silently resolved to undefined for seven
// months. This suite is the structural fix's tripwire:
//
//   - Every read of a served section now routes through ONE accessor
//     per side: api/lib/cache-sections.js on the server,
//     getServedSection in app.html, ptServedSection in pretrip.html.
//   - The fixture is NOT hand-shaped: stored blobs are built with the
//     section names the server's own code contracts on (cache-health's
//     STABLE/DYNAMIC lists + the dynamic names cron-cache builds), then
//     run through api/cache.js's REAL GET handler (its response shaping
//     is the lib's cacheResponseData, called by the handler itself).
//     The client accessor is extracted from app.html and run against
//     that response. If the server ever changes the envelope, the
//     handler's output changes and these assertions fail -- loudly,
//     here, instead of silently in a feature.
//   - The suite fails whenever an accessor path for a section the
//     server contracts to serve resolves to undefined.
//
// The reroute return hint was the audit's one mismatch, held inert by
// a stop-condition marker in this suite until Claude ruled on its
// structure (msg 292, ruling on msg 289; Beau approved the build
// Dec 19, 2026). The behavior tests at the bottom replace that marker:
// the hint is extracted from app.html and run against the server's own
// response, like every other client read here.
//
//   node --test test/cache-served-shape.test.mjs
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const blobStubSrc = [
  'export async function list({ prefix } = {}) {',
  '  const table = globalThis.__shapeBlobTable || {};',
  '  if (prefix && Object.prototype.hasOwnProperty.call(table, prefix)) {',
  "    return { blobs: [{ url: 'https://blob.test/' + prefix, downloadUrl: 'https://blob.test/' + prefix, pathname: prefix, uploadedAt: '2026-12-19T00:00:00.000Z' }] };",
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ------------------------------------------------------------
// Section-name contracts, parsed from the server's own code --
// never hand-listed here (a hand list would encode this suite's
// assumption and pass forever, which is the failure being fixed).
function parseNameList(src, marker) {
  const i = src.indexOf(marker);
  assert.ok(i !== -1, 'marker found: ' + marker);
  const open = src.indexOf('[', i);
  const close = src.indexOf(']', open);
  const names = [...src.slice(open, close).matchAll(/'([A-Z][A-Z0-9_]*)'/g)].map(m => m[1]);
  assert.ok(names.length > 0, 'names parsed after ' + marker);
  return names;
}

// The fixture's section sets come from the BUILDER's own definitions
// (cron-cache's prompt maps, DL keys only) -- the strongest contract on
// what the server serves. cache-health's lists are pinned EQUAL to
// them below: since the msg 289 derivation (Dec 19, 2026), health
// derives its checked lists from the builder's prompt maps via
// builderSectionNames, so the equality is structural -- the pin exists
// so a future hand-copied list fails here instead of silently omitting
// a section again (the copied list missed PARK_SERVICES and
// DINING_CLOSURES; see test/cache-health-sections.test.mjs).
const cronSrc = readSrc('api/cron-cache.js');
function builderNames(regionStart, regionEnd) {
  const seg = cronSrc.slice(cronSrc.indexOf(regionStart), regionEnd ? cronSrc.indexOf(regionEnd) : undefined);
  const names = [...seg.matchAll(/\n {2}([A-Z][A-Z0-9_]*):\{\n {4}system:/g)].map(m => m[1]);
  assert.ok(names.length > 0, 'builder names parsed: ' + regionStart);
  return names.filter(n => !n.endsWith('_WDW'));
}
const STABLE_NAMES = builderNames('const STABLE_SECTION_PROMPTS', 'const DYNAMIC_SECTION_PROMPTS');
const DYNAMIC_NAMES = [...new Set([
  ...builderNames('const DYNAMIC_SECTION_PROMPTS', null),
  'SHOWS', // synthesized by cron-cache on every dynamic write (asserted below)
])];
assert.ok(cronSrc.includes('sections.SHOWS = {'), 'cron-cache synthesizes SHOWS on write');
process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-secret';
process.env.ADMIN_KEY = process.env.ADMIN_KEY || 'test-admin';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
const healthMod = await import('../api/cache-health.js');
assert.deepEqual(healthMod.STABLE_SECTIONS, STABLE_NAMES,
  'cache-health stable list is the builder list');
assert.deepEqual(healthMod.DYNAMIC_SECTIONS, DYNAMIC_NAMES.filter((n) => n !== 'SHOWS'),
  'cache-health dynamic list is the builder list (SHOWS is synthesized on write, not built)');

// What each server consumer asks for, parsed from its own source.
const aiSrc = readSrc('api/ai.js');
const gsSrc = readSrc('api/generateschedule.js');
const roSrc = readSrc('api/reoptimize.js');
const CONSUMER_LISTS = [
  ['ai.js stable', parseNameList(aiSrc, 'const cacheCtx = await buildCacheContext(')],
  ['ai.js dynamic', parseNameList(aiSrc, 'flattenServedSections(dynamicData,')],
  ['generateschedule stable', parseNameList(gsSrc, 'const cacheCtx = await buildCacheContext(')],
  ['generateschedule dynamic', parseNameList(gsSrc, 'const dynamicSections')],
  ['reoptimize stable', parseNameList(roSrc, 'const cacheCtx = await buildCacheContext(')],
  ['reoptimize dynamic', parseNameList(roSrc, 'const dynamicSections')],
];

// ------------------------------------------------------------
// Stored-blob fixtures, in the wrapper cron-cache's blobStore
// writes ({data: <envelope>, ts}). Values are markers; structured
// sections get structured markers like production carries.
function sectionValue(name) {
  if (name === 'WAIT_PATTERNS') return {
    // All three levels agree: shortest block is 'late' at every level.
    'Space Mountain': {
      light: { rope_drop: 25, midday: 50, afternoon: 45, evening: 30, late: 15 },
      moderate: { rope_drop: 30, midday: 65, afternoon: 55, evening: 40, late: 20 },
      heavy: { rope_drop: 40, midday: 85, afternoon: 70, evening: 55, late: 35 },
    },
    // Levels disagree on the shortest block (rope_drop / evening / late).
    'Indiana Jones Adventure': {
      light: { rope_drop: 10, midday: 60, afternoon: 55, evening: 40, late: 30 },
      moderate: { rope_drop: 35, midday: 75, afternoon: 70, evening: 25, late: 45 },
      heavy: { rope_drop: 50, midday: 95, afternoon: 90, evening: 60, late: 30 },
    },
    // Agreeing entry that the CATALOG fixture deliberately omits:
    // matching goes through the catalog, so this ride gets no hint.
    'Big Thunder Mountain Railroad': {
      light: { rope_drop: 20, midday: 40, afternoon: 35, evening: 10, late: 25 },
      moderate: { rope_drop: 25, midday: 55, afternoon: 45, evening: 15, late: 30 },
      heavy: { rope_drop: 35, midday: 70, afternoon: 60, evening: 20, late: 40 },
    },
  };
  if (name === 'LAND_MAP') return { lands: { 'Main Street USA': { adjacent: [], attractions: [] } } };
  if (name === 'CATALOG') return { attractions: [
    { id: 'space_mountain', name: 'Space Mountain' },
    { id: 'indiana_jones_adventure', name: 'Indiana Jones Adventure' },
    // In the catalog but absent from the WAIT_PATTERNS fixture: no hint.
    { id: 'matterhorn_bobsleds', name: 'Matterhorn Bobsleds' },
  ] };
  if (name === 'SHOWS') return { shows: [{ name: 'FIXTURE SHOW' }] };
  if (name.endsWith('CLOSURES')) return [{ name: 'FIXTURE CLOSURE', dates: [] }];
  return 'FIXTURE TEXT FOR ' + name;
}
function storedBlob(names) {
  const sections = {};
  for (const n of names) sections[n] = sectionValue(n);
  return {
    data: {
      built_at: '2026-12-19T00:00:00.000Z',
      park: 'dl',
      cache_type: 'fixture',
      sections,
      section_meta: {},
      last_updated: '2026-12-19T00:00:00.000Z',
    },
    ts: 1766188800000,
  };
}
const STABLE_STORED = storedBlob(STABLE_NAMES);
const DYNAMIC_STORED = storedBlob(DYNAMIC_NAMES);

globalThis.__shapeBlobTable = {
  'twize/park_intel_dl_stable.json': STABLE_STORED,
  'twize/park_intel_dl_dynamic.json': DYNAMIC_STORED,
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  const key = Object.keys(globalThis.__shapeBlobTable).find(k => u.endsWith(k));
  if (key) return { ok: true, json: async () => globalThis.__shapeBlobTable[key], text: async () => JSON.stringify(globalThis.__shapeBlobTable[key]) };
  return realFetch(url);
};

// ------------------------------------------------------------
// The server's own response code: api/cache.js's GET handler.
const { default: cacheHandler } = await import('../api/cache.js');
const { servedSections, servedSection, servedSectionText, flattenServedSections, servedEnvelope, cacheResponseData } = await import('../api/lib/cache-sections.js');

async function runCacheGet(key) {
  const res = {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(o) { this.body = o; return this; },
    end() { return this; },
  };
  await cacheHandler({ method: 'GET', query: { key }, headers: {} }, res);
  return res.body;
}

// Client accessors, extracted from the pages themselves.
function extractFn(src, sig) {
  const start = src.indexOf(sig);
  assert.ok(start !== -1, 'function found: ' + sig);
  let depth = 0;
  let j = src.indexOf('{', start);
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}
const appSrc = readSrc('app.html');
const clientFns = new Function(
  extractFn(appSrc, 'function getServedSection') + '\n' +
  extractFn(appSrc, 'function composeParkIntelFromStable') +
  '\nreturn { getServedSection, composeParkIntelFromStable };')();
const pretripSrc = readSrc('pretrip.html');
const ptServedSection = new Function(
  extractFn(pretripSrc, 'function ptServedSection') +
  '\nreturn ptServedSection;')();
// The hint, extracted from app.html with the accessor it reads through.
// wpReturnHint takes the served envelope as its stableCacheCtx global,
// so the factory binds a fixture context per call: hintFor(ctx)(ride).
const hintFor = new Function('stableCacheCtx',
  extractFn(appSrc, 'function getServedSection') + '\n' +
  extractFn(appSrc, 'function wpReturnHint') +
  '\nreturn wpReturnHint;');

// ------------------------------------------------------------
test('server response: the handler serves the envelope; every contracted stable section resolves through the client accessor', async () => {
  const body = await runCacheGet('park_intel_dl_stable');
  assert.equal(body.hit, true);
  const served = body.data;
  // The envelope is the shape: sections one level down, never top-level.
  assert.equal(served.WAIT_PATTERNS, undefined, 'top-level section read stays undefined (the original bug shape)');
  for (const name of STABLE_NAMES) {
    assert.notEqual(clientFns.getServedSection(served, name), undefined,
      'client accessor resolves ' + name + ' against the real server response');
  }
  const composed = clientFns.composeParkIntelFromStable(served);
  assert.ok(composed.includes('FIXTURE TEXT FOR ROPE_DROP_STRATEGY'), 'compose reads through the accessor');
});

test('server response: dynamic sections resolve through the pretrip accessor', async () => {
  const body = await runCacheGet('park_intel_dl_dynamic');
  assert.equal(body.hit, true);
  assert.notEqual(ptServedSection(body.data, 'SHOWS'), undefined, 'SHOWS resolves for pretrip');
  const stable = await runCacheGet('park_intel_dl_stable');
  assert.notEqual(ptServedSection(stable.data, 'CATALOG'), undefined, 'CATALOG resolves for pretrip');
});

test('server accessor: every consumer-requested section resolves against the stored blobs', () => {
  for (const [label, names] of CONSUMER_LISTS) {
    const stored = label.includes('dynamic') ? DYNAMIC_STORED : STABLE_STORED;
    const flat = flattenServedSections(stored, names);
    for (const name of names) {
      // PARK_HOURS is the one documented non-section in a consumer
      // list: generateschedule's buildCacheContext synthesizes it
      // from the park_hours_intel blob ("no cache section carries
      // it"). Pin the exception -- any OTHER unresolvable name fails.
      if (name === 'PARK_HOURS') {
        assert.ok(!STABLE_NAMES.includes('PARK_HOURS'), 'PARK_HOURS stays a non-section (synthesized, not served)');
        continue;
      }
      assert.notEqual(flat[name], undefined, label + ': ' + name + ' resolves');
      assert.notEqual(servedSection(stored, name), undefined, label + ': servedSection ' + name);
    }
  }
  // The accessor also accepts the response envelope directly.
  assert.equal(servedSections(STABLE_STORED), STABLE_STORED.data.sections);
  assert.equal(servedEnvelope(DYNAMIC_STORED), DYNAMIC_STORED.data);
  assert.equal(servedSectionText(STABLE_STORED, 'WAIT_PATTERNS'), JSON.stringify(sectionValue('WAIT_PATTERNS')));
});

test('accessor failure signal: a missing section resolves to undefined (this is what must fail loudly)', () => {
  assert.equal(servedSection({ data: { sections: {} } }, 'WAIT_PATTERNS'), undefined);
  assert.equal(servedSection(null, 'WAIT_PATTERNS'), undefined);
  assert.equal(clientFns.getServedSection({ sections: {} }, 'WAIT_PATTERNS'), undefined);
  // The flat shape the hint assumed is NOT blessed by the accessor:
  assert.equal(servedSection({ WAIT_PATTERNS: { x: 1 } }, 'WAIT_PATTERNS'), undefined);
  assert.equal(clientFns.getServedSection({ WAIT_PATTERNS: { x: 1 } }, 'WAIT_PATTERNS'), undefined);
  // Legacy content shaping is untouched:
  assert.equal(cacheResponseData({ data: 'legacy text', ts: 1 }), 'legacy text');
});

test('source pins: no hand-rolled .data.sections remains in the migrated consumers', () => {
  for (const rel of ['api/cache.js', 'api/ai.js', 'api/generateschedule.js', 'api/reoptimize.js',
    'api/cache-health.js', 'api/closures-digest.js', 'api/trip-closure-scan.js', 'api/trip.js', 'api/dining.js']) {
    assert.ok(!readSrc(rel).includes('.data.sections'), rel + ' routes section reads through the accessor');
  }
  for (const rel of ['api/ai.js', 'api/generateschedule.js', 'api/reoptimize.js', 'api/cache-health.js',
    'api/closures-digest.js', 'api/trip-closure-scan.js', 'api/trip.js', 'api/cron-cache.js']) {
    assert.ok(readSrc(rel).includes('lib/cache-sections.js'), rel + ' imports the shared accessor');
  }
  assert.ok(appSrc.includes('getServedSection(stable,plan[i][0])'), 'compose reads through the client accessor');
  assert.ok(pretripSrc.includes("ptServedSection(res && res.data, 'SHOWS')"), 'pretrip SHOWS read routes through its accessor');
  assert.ok(pretripSrc.includes("ptServedSection(res && res.data, 'CATALOG')"), 'pretrip CATALOG read routes through its accessor');
});

// ------------------------------------------------------------
// The hint, built per Claude's msg-292 ruling (replacing this
// suite's stop-condition marker, which pinned the hint inert while
// its expected entry structure did not exist). Behavior contract:
//   - reads WAIT_PATTERNS through getServedSection, off the server's
//     own response -- never the top-level path that never existed;
//   - renders ONLY when light, moderate and heavy all agree on the
//     ride's shortest block; disagreement renders nothing;
//   - states a fact in the section's block vocabulary ("Waits for X
//     are typically shortest after 7 PM"), never an instruction;
//   - rides match the section's keys through the CATALOG's canonical
//     names; an unmatched ride gets no hint;
//   - screen-only: the hint text is never fed to the AI prompt
//     (/api/ai injects the WAIT_PATTERNS section itself).

test('hint: renders the agreed block as a fact when all three crowd levels agree', async () => {
  // The fixture entries really are crowd-level nested (the shape the
  // old hint could not read at all):
  const wp = servedSection(STABLE_STORED, 'WAIT_PATTERNS');
  const entry = wp['Space Mountain'];
  assert.equal(typeof entry, 'object');
  assert.equal(entry.rope_drop, undefined, 'section entries are crowd-level nested, not flat block maps');
  assert.equal(typeof entry.moderate.midday, 'number', 'waits live one level down, under the crowd level');
  const body = await runCacheGet('park_intel_dl_stable');
  assert.equal(body.hit, true);
  assert.equal(hintFor(body.data)('Space Mountain'),
    ' Waits for Space Mountain are typically shortest after 7 PM.',
    'all three levels agree on late (7PM+) -- the hint renders, in fact form');
});

test('hint: renders nothing when the crowd levels disagree', async () => {
  const body = await runCacheGet('park_intel_dl_stable');
  assert.equal(hintFor(body.data)('Indiana Jones Adventure'), '',
    'light/moderate/heavy pick rope_drop/evening/late -- no level is chosen, so no hint');
});

test('hint: renders nothing for rides the catalog cannot place in the section', async () => {
  const body = await runCacheGet('park_intel_dl_stable');
  const hint = hintFor(body.data);
  assert.equal(hint('Matterhorn Bobsleds'), '', 'in the catalog but absent from the section');
  assert.equal(hint('Big Thunder Mountain Railroad'), '', 'in the section but absent from the catalog -- matching goes through the catalog');
  assert.equal(hint('Not A Real Ride'), '', 'in neither the catalog nor the section');
  assert.equal(hintFor({ sections: {} })('Space Mountain'), '', 'no sections served, no hint');
  assert.equal(hintFor(null)('Space Mountain'), '', 'no cache at all, no hint');
});

test('hint: fact form only, read through the accessor, and never fed to the AI prompt', () => {
  assert.ok(!appSrc.includes('stableCacheCtx.WAIT_PATTERNS'),
    'the never-existent top-level read is gone');
  assert.ok(appSrc.includes("getServedSection(stableCacheCtx,'WAIT_PATTERNS')"),
    'the hint reads WAIT_PATTERNS through the client accessor');
  assert.ok(appSrc.includes('are typically shortest'),
    'the hint template states a fact');
  assert.ok(!appSrc.includes('for shorter waits'),
    'the old imperative template ("Return to X during ... for shorter waits") is gone');
  assert.ok(!appSrc.includes('WAIT_PATTERNS suggest'),
    'no "WAIT_PATTERNS suggest:" feed remains anywhere');
  const promptHintLines = appSrc.split('\n').filter(l => l.includes('prompt_txt') && l.includes('returnHint'));
  assert.deepEqual(promptHintLines, [], 'no AI prompt construction references the hint');
});
