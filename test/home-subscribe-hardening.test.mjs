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
