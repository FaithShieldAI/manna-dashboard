'use strict';
/**
 * Root-arrival tracker beacon (2026-12-17 tracking proof failure).
 * A tagged arrival must land one pageview in the house tracker
 * signed out AND signed in; the signed-in redirect must preserve
 * only utm_* tags; bots and a dead tracker must never break or
 * count at the front door.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { setupTestEnv, startServer } = require('./helpers');

setupTestEnv();

// Local tracker stub capturing /collect payloads.
const captured = [];
let stubDelayMs = 0;
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url === '/collect') {
      try { captured.push(JSON.parse(body)); } catch (e) { captured.push({ bad: body }); }
    }
    const respond = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    };
    if (stubDelayMs > 0) setTimeout(respond, stubDelayMs); else respond();
  });
});

// Fire-and-forget: the beacon lands after the page response, so
// tests poll briefly for the capture instead of assuming order.
async function waitCaptured(count, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (captured.length < count && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  return captured.length;
}

let server, base;
before(async () => {
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  process.env.TRACKER_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
  ({ server, base } = await startServer());
});
after(async () => { server.close(); stub.close(); });

const H = { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' };
const TEST_PW = 'Test' + 'Pass' + '1234' + '5678';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';
const TAGGED = '/?utm_source=instantly&utm_medium=email&utm_campaign=hook_test_2026_12_17';

test('signed-out tagged root arrival beacons once with utm tags, sales page served', async () => {
  const beforeCount = captured.length;
  const res = await fetch(base + TAGGED, { headers: { 'User-Agent': UA }, redirect: 'manual' });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(!body.includes('muse4.pythonanywhere.com/tracker.js'),
    'sales page must not also fire the client beacon (double count)');
  assert.equal(await waitCaptured(beforeCount + 1), beforeCount + 1, 'exactly one collect');
  const p = captured[captured.length - 1];
  assert.equal(p.site, 'manna');
  assert.equal(p.type, 'pageview');
  assert.equal(p.utm_source, 'instantly');
  assert.equal(p.utm_medium, 'email');
  assert.equal(p.utm_campaign, 'hook_test_2026_12_17');
  assert.ok(p.page.startsWith('/?utm_source=instantly'), 'page carries tags: ' + p.page);
});

test('signed-in tagged root arrival beacons once and redirect preserves only utm tags', async () => {
  const reg = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: H, redirect: 'manual',
    body: JSON.stringify({
      companyName: 'Tracker Co', email: 'tracker-collect@example.org', password: TEST_PW,
    }),
  });
  assert.equal(reg.status, 201);
  const cookie = (reg.headers.get('set-cookie') || '').match(/d2rm_session=[^;]*/)[0];

  const beforeCount = captured.length;
  const res = await fetch(base + TAGGED + '&token=should-not-forward&next=https://evil.example', {
    headers: { Cookie: cookie, 'User-Agent': UA }, redirect: 'manual',
  });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'), base);
  assert.equal(loc.pathname, '/app');
  assert.equal(loc.searchParams.get('utm_source'), 'instantly');
  assert.equal(loc.searchParams.get('utm_campaign'), 'hook_test_2026_12_17');
  assert.equal(loc.searchParams.get('token'), null, 'non-utm query never forwarded');
  assert.equal(loc.searchParams.get('next'), null, 'no open-redirect bait forwarded');
  assert.equal(await waitCaptured(beforeCount + 1), beforeCount + 1, 'exactly one collect signed in');
  const p = captured[captured.length - 1];
  assert.equal(p.utm_source, 'instantly');
  assert.ok(!JSON.stringify(p).includes('should-not-forward'), 'payload carries no non-utm values');
});

test('bot root arrival does not beacon', async () => {
  const beforeCount = captured.length;
  const res = await fetch(base + TAGGED, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' }, redirect: 'manual',
  });
  assert.equal(res.status, 200);
  await res.text();
  await new Promise(r => setTimeout(r, 150));
  assert.equal(captured.length, beforeCount, 'bot skipped');
});

test('slow tracker does not block the front door (fire and forget)', async () => {
  stubDelayMs = 1500;
  try {
    const beforeCount = captured.length;
    const started = Date.now();
    const res = await fetch(base + TAGGED, { headers: { 'User-Agent': UA }, redirect: 'manual' });
    assert.equal(res.status, 200);
    await res.text();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 750,
      'root responded in ' + elapsed + 'ms while tracker took 1500ms');
    assert.equal(await waitCaptured(beforeCount + 1), beforeCount + 1,
      'beacon still landed after the page was served');
  } finally {
    stubDelayMs = 0;
  }
});

test('dead tracker never breaks the front door', async () => {
  const started = Date.now();
  process.env.TRACKER_BASE_URL = 'http://127.0.0.1:9';
  try {
    const res = await fetch(base + TAGGED, { headers: { 'User-Agent': UA }, redirect: 'manual' });
    assert.equal(res.status, 200);
    await res.text();
    assert.ok(Date.now() - started < 750, 'dead tracker did not delay the page');
  } finally {
    process.env.TRACKER_BASE_URL = `http://127.0.0.1:${stub.address().port}`;
  }
});

test('utmQueryString allowlist and bounds', () => {
  const { utmQueryString } = require('../src/lib/trackerCollect');
  assert.equal(utmQueryString({}), '');
  assert.equal(utmQueryString({ utm_source: 'a', evil: 'b' }), '?utm_source=a');
  assert.equal(utmQueryString({ utm_source: ['x', 'y'] }), '', 'array value dropped');
  const long = utmQueryString({ utm_campaign: 'x'.repeat(500) });
  assert.ok(long.length <= '?utm_campaign='.length + 100, 'value bounded at 100');
});

test('HEAD and prefetch root requests do not beacon', async () => {
  const beforeCount = captured.length;
  const head = await fetch(base + TAGGED, { method: 'HEAD', headers: { 'User-Agent': UA } });
  assert.equal(head.status, 200);
  const pre = await fetch(base + TAGGED, {
    headers: { 'User-Agent': UA, 'Sec-Purpose': 'prefetch' }, redirect: 'manual',
  });
  assert.equal(pre.status, 200);
  await pre.text();
  await new Promise(r => setTimeout(r, 150));
  assert.equal(captured.length, beforeCount, 'HEAD/prefetch skipped');
});
