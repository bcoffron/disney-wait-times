import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Spec 2 hardening (Claude msg 312 findings): the signup endpoint must not
// leak provider error details to the browser, must not accept browser posts
// from arbitrary origins, must not key its rate limit on the spoofable
// x-forwarded-for header, and must not log provider payloads (which can echo
// the submitted email). The homepage structured data must not carry a price
// offer, a trial claim, or platform claims. Static, data-only assertions.

function read(p) { return readFileSync(new URL('../' + p, import.meta.url), 'utf8'); }

test('subscribe endpoint: no wildcard CORS, origin enforced, rate limit on the edge header', () => {
  const s = read('api/subscribe.js');
  assert.ok(!s.includes("Access-Control-Allow-Origin', '*'"), 'wildcard CORS must be gone');
  assert.ok(s.includes("req.headers['x-vercel-forwarded-for']"), 'rate limit must key on x-vercel-forwarded-for');
  assert.ok(!s.includes("req.headers['x-forwarded-for']"), 'spoofable x-forwarded-for must not be read');
  assert.ok(s.includes('ALLOWED_ORIGINS'), 'origin allowlist must exist');
});

test('subscribe endpoint: no provider details to the browser, no payload logging', () => {
  const s = read('api/subscribe.js');
  assert.ok(!/\.json\(\{[^}]*detail\s*:/.test(s), 'no response may carry a detail field');
  assert.ok(!s.includes("console.error('Resend contact error:', contactData)"), 'provider payload must not be logged');
});

test('homepage structured data: no offer, no trial claim, no platform claim', () => {
  const h = read('api/home.js');
  assert.ok(!h.includes('Free trial available'), 'trial claim must be gone');
  const marker = 'application/ld+json">';
  const blocks = [];
  let i = 0;
  for (;;) {
    const a = h.indexOf(marker, i);
    if (a < 0) break;
    const b = h.indexOf('<\\/script>', a);
    blocks.push(JSON.parse(h.slice(a + marker.length, b)));
    i = b + 1;
  }
  const app = blocks.find((x) => x['@type'] === 'SoftwareApplication');
  assert.ok(app, 'SoftwareApplication block present');
  assert.ok(!('offers' in app), 'offers object must be gone');
  assert.ok(!('operatingSystem' in app), 'operatingSystem must be gone');
});

test('homepage copy: approved strings in, early-access out, title/description/hero unchanged per Beau', () => {
  const h = read('api/home.js');
  assert.ok(!h.includes('Get early access'), 'early-access overclaim must be gone');
  assert.ok(h.includes('Notify me at launch'), 'approved button text present');
  assert.ok(h.includes('A calmer, less stressful way to plan your Disneyland Resort visit is almost here. Walt Disney World and Universal are planned for the future.'), 'approved tease line present');
  assert.ok(h.includes('Planning suggestions as your day changes.'), 'approved callout present');
  assert.ok(h.includes('One launch announcement. Unsubscribe anytime.'), 'approved fine print present');
  assert.ok(h.includes('for="signup-email"'), 'email field label present');
  assert.ok(h.includes('&copy; 2027 Lunchbox Dad, LLC'), '2027 copyright present');
  assert.ok(h.includes('themeparkcopilot.com/support'), 'footer Support link present');
  assert.ok(h.includes('All photos &copy; Lunchbox Dad, LLC'), 'photo line names the LLC');
  // Beau's ruling (2027-01-01): the title, description and hero stay exactly
  // as they are — the product is never advertised as Disneyland-only.
  assert.ok(h.includes('AI-Powered Disneyland &amp; Disney World Planner'), 'title unchanged per Beau');
  assert.ok(h.includes('never waste time in the wrong line'), 'description unchanged per Beau');
});

test('welcome copy: approved body in subscribe.js; the-moment phrasing out everywhere', () => {
  const sub = read('api/subscribe.js');
  assert.ok(sub.includes('Thanks for joining the Theme Park Co-Pilot launch list.'), 'approved welcome copy present');
  assert.ok(!sub.includes('the moment'), 'no the-moment phrasing in subscribe.js');
  assert.ok(!read('api/home.js').includes('email you the moment'), 'no the-moment phrasing in home.js');
});
