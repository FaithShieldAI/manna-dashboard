'use strict';
/* Video packs + HeyGen wallet gate (prep 2026-12-21). Stripe and the
 * HeyGen balance fetch are faked; no network, no keys, no email. */
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupTestEnv, startServer, client } = require('./helpers');
setupTestEnv();
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_video_packs';
const { db } = require('../src/db');
const stripeLib = require('../src/lib/stripe');
const videoPacks = require('../src/lib/videoPacks');
const videogen = require('../src/lib/videogen');

const sessions = [];
stripeLib.getStripe = () => ({
  checkout: { sessions: { create: async (p) => {
    sessions.push(p); return { id: 'cs_pack_1', url: 'https://checkout.stripe.test/cs_pack_1' }; } } },
  subscriptions: { retrieve: async () => null },
  webhooks: { constructEvent: (body) => JSON.parse(body.toString()) },
});
let server, base;
before(async () => { ({ server, base } = await startServer()); });
after(async () => { server.close(); });
afterEach(() => { videoPacks._resetForTests(); videogen._resetProvider(); });

function walletFetch(balance) {
  return async (url, opts) => {
    assert.match(String(url), /\/v3\/users\/me$/);
    assert.ok('X-Api-Key' in opts.headers);
    return { status: 200, json: async () => ({ data: { remaining_balance: balance } }) };
  };
}
async function register(email, plan, active) {
  const jar = { cookie: '' };
  const c = client(base, {}, jar);
  const r = await c.post('/api/auth/register', {
    companyName: 'Pack Co', email, password: 'pack-test-pw-1234', plan });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const tid = db.prepare('SELECT tenant_id FROM users WHERE email=?').get(email).tenant_id;
  if (active) db.prepare("UPDATE tenants SET subscription_status='active' WHERE id=?").run(tid);
  return { c, tid, jar };
}

test('balance extraction + threshold', () => {
  assert.equal(videoPacks.extractBalanceUsd({ data: { remaining_balance: 6.12 } }), 6.12);
  assert.equal(videoPacks.extractBalanceUsd({ wallet: { balance: '30' } }), 30);
  assert.equal(videoPacks.extractBalanceUsd({ data: {} }), null);
  // Docs shape: data.wallet.remaining_balance + currency. USD reads,
  // non-USD (credits) is could-not-read, never dollars vs $25.
  assert.equal(videoPacks.extractBalanceUsd(
    { data: { wallet: { remaining_balance: 100, currency: 'usd' } } }), 100);
  assert.equal(videoPacks.extractBalanceUsd(
    { data: { wallet: { remaining_balance: 100, currency: 'USD' } } }), 100);
  assert.equal(videoPacks.extractBalanceUsd(
    { data: { wallet: { remaining_balance: 100, currency: 'credits' } } }), null);
  assert.equal(videoPacks.extractBalanceUsd(
    { data: { wallet: { remaining_balance: 100 }, currency: 'credits' } }), null);
  assert.equal(videoPacks.lowThresholdUsd({}), 25);
  assert.equal(videoPacks.lowThresholdUsd({ HEYGEN_LOW_BALANCE_USD: '10' }), 10);
});

test('wallet low / ok / unknown all gate pack sale correctly', async () => {
  const { c } = await register('pack-heavy@example.org', 'heavy10', true);
  videoPacks._setFetchForTests(walletFetch(6.12));
  let r = await c.post('/api/billing/video-pack/checkout', {});
  assert.equal(r.status, 503); assert.equal(r.json.error, 'video_pack_unavailable');
  assert.equal(sessions.length, 0);
  videoPacks._setFetchForTests(async () => ({ status: 500, json: async () => ({}) }));
  r = await c.post('/api/billing/video-pack/checkout', {});
  assert.equal(r.status, 503); assert.equal(sessions.length, 0);
  // Credits currency, big number: still could-not-read, sale blocked.
  videoPacks._setFetchForTests(async () => ({ status: 200, json: async () =>
    ({ data: { wallet: { remaining_balance: 9999, currency: 'credits' } } }) }));
  const ws = await videoPacks.walletStatus({ force: true });
  assert.equal(ws.known, false); assert.equal(ws.low, true);
  assert.equal(ws.reason, 'balance_unreadable'); assert.equal(ws.balance_usd, null);
  r = await c.post('/api/billing/video-pack/checkout', {});
  assert.equal(r.status, 503); assert.equal(sessions.length, 0);
  videoPacks._setFetchForTests(walletFetch(100));
  r = await c.post('/api/billing/video-pack/checkout', {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].mode, 'payment');
  assert.equal(sessions[0].line_items[0].price_data.unit_amount, 5000);
  assert.equal(sessions[0].metadata.kind, 'video_pack_10min');
});

test('starter cannot buy a pack; CSRF middleware blocks headerless POST', async () => {
  const { c, jar } = await register('pack-starter@example.org', 'starter', true);
  videoPacks._setFetchForTests(walletFetch(100));
  const r = await c.post('/api/billing/video-pack/checkout', {});
  assert.equal(r.status, 403); assert.equal(r.json.error, 'video_pack_not_eligible');
  // Real CSRF middleware: signed-in cookie, NO X-Requested-With header.
  const res = await fetch(base + '/api/billing/video-pack/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: jar.cookie }, body: '{}' });
  assert.equal(res.status, 403);
  const j = await res.json();
  assert.equal(j.error, 'csrf_check_failed');
});

test('webhook credits 10 minutes once, subscription untouched', async () => {
  const { tid } = await register('pack-hook@example.org', 'heavy30', true);
  const before = db.prepare('SELECT plan, subscription_status, stripe_subscription_id FROM tenants WHERE id=?').get(tid);
  const event = { type: 'checkout.session.completed', data: { object: {
    id: 'cs_pack_hook_1', mode: 'payment', payment_status: 'paid', amount_total: 5000,
    customer: 'cus_x', subscription: null,
    metadata: { tenant_id: String(tid), kind: 'video_pack_10min' } } } };
  for (let i = 0; i < 2; i++) {
    const res = await fetch(base + '/api/billing/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': 't' },
      body: JSON.stringify(event) });
    assert.equal(res.status, 200);
  }
  const pool = videoPacks.poolState(db, tid, 'heavy30');
  assert.equal(pool.base_minutes, 30); assert.equal(pool.pack_minutes, 10);
  assert.equal(pool.total_minutes, 40);
  const afterRow = db.prepare('SELECT plan, subscription_status, stripe_subscription_id FROM tenants WHERE id=?').get(tid);
  assert.deepEqual(afterRow, before);
});

test('pool exhaustion blocks creation; pack reopens it', async () => {
  videogen._setProviderForTests({ name: 'mock',
    createVideo: async () => ({ providerJobId: 'mock-pack' }),
    getVideoStatus: async () => ({ status: 'processing' }) });
  const { c, tid } = await register('pack-pool@example.org', 'heavy10', true);
  db.prepare(`INSERT INTO video_jobs (tenant_id, script, avatar_key, voice_key, status, duration_s)
    VALUES (?,?,?,?, 'completed', 600)`).run(tid, 'x'.repeat(800), 'a', 'v');
  let r = await c.post('/api/videos/jobs', { script: 'hello there friend' });
  assert.equal(r.status, 403); assert.equal(r.json.error, 'video_limit_reached');
  assert.match(r.json.note, /10-minute pack/);
  videoPacks.creditPack(db, { tenantId: tid, sessionId: 'cs_pool_1' });
  r = await c.post('/api/videos/jobs', { script: 'hello there friend' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.entitlement.pool.total_minutes, 20);
});

test('wallet-status is house admin only; screens have banner+button, no new confirm()', async () => {
  const { c } = await register('pack-outsider@example.org', 'heavy10', true);
  const r = await c.get('/api/videos/wallet-status');
  assert.equal(r.status, 403);
  const screen = fs.readFileSync(path.join(__dirname, '..', 'public/js/decisions-screen.js'), 'utf8');
  assert.match(screen, /heygen-wallet-banner/);
  assert.match(screen, /Video pack sales are blocked/);
  assert.ok(!screen.includes('confirm('));
  const dash = fs.readFileSync(path.join(__dirname, '..', 'public/dashboard-template.html'), 'utf8');
  assert.match(dash, /video-pack-buy/);
  assert.match(dash, /Buy 10 more minutes/);
  assert.equal((dash.match(/confirm\(/g) || []).length, 1); // pre-existing leads one only
});
