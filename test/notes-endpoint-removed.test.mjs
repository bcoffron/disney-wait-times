// Spec 1 (pre-submission): shared notes disabled and Pusher removed, server side.
// Static assertions over the repo tree — no handler imports, no network.
// The client-side removal (app.html) is spec 1b and is not covered here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('notes endpoint and pusher-config endpoint are deleted (404 in production)', () => {
  assert.equal(existsSync(join(root, 'api/vipnotes.js')), false, 'api/vipnotes.js must not exist');
  assert.equal(existsSync(join(root, 'api/config.js')), false, 'api/config.js must not exist');
});

test('vercel.json sends the deleted endpoints to the 404 handler, ahead of the homepage catch-all', () => {
  const v = JSON.parse(read('vercel.json'));
  const fnKeys = Object.keys(v.functions || {});
  assert.ok(!fnKeys.some((k) => /vipnotes|api\/config\.js/.test(k)), 'no functions entry for the deleted endpoints');
  const rewrites = v.rewrites || [];
  const catchAll = rewrites.findIndex((r) => r.source === '/:path*' && r.destination === '/api/home');
  assert.ok(catchAll > -1, 'homepage catch-all rewrite present (ordering baseline)');
  for (const p of ['/api/vipnotes', '/api/config']) {
    const i = rewrites.findIndex((r) => r.source === p && r.destination === '/api/not-found');
    assert.ok(i > -1, p + ' must rewrite to /api/not-found');
    assert.ok(i < catchAll, p + ' rewrite must precede the homepage catch-all');
  }
});

test('pusher package is gone from package.json and the lock file', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(!('pusher' in (pkg.dependencies || {})), 'package.json must not depend on pusher');
  const lock = JSON.parse(read('package-lock.json'));
  assert.ok(!('node_modules/pusher' in (lock.packages || {})), 'lock must not contain node_modules/pusher');
});

test('no server file references pusher; vipnotes survives only in the salt-path registry', () => {
  // api/lib/salt-paths.js keeps the vipnotes.json path helpers on purpose: the
  // stored notes record stays quarantined at its salted path (spec 3 moves it
  // to private storage untouched). Every other server reference must be gone.
  const pusherHits = [];
  const vipnotesHits = [];
  const walk = (dir) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = dir + '/' + e.name;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) {
        const src = read(p);
        if (/pusher/i.test(src)) pusherHits.push(p);
        if (/vipnotes/i.test(src) && p !== 'api/lib/salt-paths.js') vipnotesHits.push(p);
      }
    }
  };
  walk('api');
  assert.deepEqual(pusherHits, [], 'pusher references remain: ' + pusherHits.join(', '));
  assert.deepEqual(vipnotesHits, [], 'vipnotes references remain: ' + vipnotesHits.join(', '));
});
