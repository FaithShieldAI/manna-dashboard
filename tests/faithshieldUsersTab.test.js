'use strict';
/**
 * FaithShield Users tab (Download Emails; Michael's correction
 * 2026-12-15): the emails we have from downloads/users, live from
 * Neon, house tenant owner/admin only. The average Manna user never
 * sees the tab and cannot reach the endpoint.
 *
 * Proof points, all with an injected Neon fetch (no network, no real
 * credential): non-house 403, house viewer denied, house admin plain
 * 503 when unconfigured, rows mapped (effective email, talked/first
 * talk, returned, consent not_recorded with reminders separate,
 * entitlement plan/status never receipt-paid, direct-emailable),
 * follow-up state joined from ses_outbox/email_dead_list, search is
 * parameterized with LIKE escapes, limit/offset capped, feed down is
 * a plain 502 with no placeholder rows, no PII in logs, and the tab
 * markup is hidden by default behind the probe.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupTestEnv, startServer, client } = require('./helpers');

const PW = 'pass' + 'word-1234';
// Fake credential for shape only; never a real value.
const FAKE_URL = 'postgresql://readonly_role:fake-pass@ep-example-123-pooler.us-east-2.aws.neon.tech/faithshield?sslmode=require';

setupTestEnv();
delete process.env.NEON_READONLY_DATABASE_URL;

let server, base, db, house, viewer, other, neonPipe;
let neonHandler = null; // (url, init) => response; null = must not be called
let neonCalls = [];
const realFetch = globalThis.fetch;

const ROWS = [
  {
    id: 3, name: 'Carol <script>alert(1)</script>',
    eff_email: 'carol@privaterelay.appleid.com',
    created_at: '2026-12-10T10:00:00.000Z', last_seen_at: '2026-12-10T11:00:00.000Z',
    source: null, platform: null, marketing_consent: null, reminders_enabled: 'true',
    first_talk_at: null, conversations: 0,
    entitlement_plans: null, entitlement_statuses: null,
    entitlement_is_trial: false, entitlement_is_pro: false,
    returned: false, direct_emailable: false,
    total_count: 3, direct_emailable_count: 2,
  },
  {
    id: 2, name: 'Bob Example',
    eff_email: 'bob@outside.example',
    created_at: '2026-12-01T10:00:00.000Z', last_seen_at: '2026-12-12T10:00:00.000Z',
    source: null, platform: null, marketing_consent: null, reminders_enabled: null,
    first_talk_at: '2026-12-01T12:00:00.000Z', conversations: 2,
    entitlement_plans: 'free', entitlement_statuses: 'trial',
    entitlement_is_trial: true, entitlement_is_pro: false,
    returned: true, direct_emailable: true,
    total_count: 3, direct_emailable_count: 2,
  },
  {
    id: 1, name: 'Alice Example',
    eff_email: 'alice@outside.example',
    created_at: '2026-11-20T10:00:00.000Z', last_seen_at: '2026-12-14T10:00:00.000Z',
    source: null, platform: null, marketing_consent: null, reminders_enabled: 'false',
    first_talk_at: '2026-11-20T11:00:00.000Z', conversations: 1,
    entitlement_plans: 'pro', entitlement_statuses: 'active',
    entitlement_is_trial: false, entitlement_is_pro: true,
    returned: true, direct_emailable: true,
    total_count: 3, direct_emailable_count: 2,
  },
];

function okNeon(rows) {
  return async () => ({ ok: true, status: 200, json: async () => ({ rows }) });
}

before(async () => {
  ({ server, base } = await startServer());
  ({ db } = require('../src/db'));
  neonPipe = require('../src/lib/agents/neonPipe');

  // Intercept only Neon calls; the test client keeps the real fetch.
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('.neon.tech')) {
      neonCalls.push({ url: String(url), init });
      assert.ok(neonHandler, 'Neon called without an injected handler');
      return neonHandler(url, init);
    }
    return realFetch(url, init);
  };

  const { unscoped } = require('../src/db');
  const password = require('../src/lib/password');
  assert.ok(unscoped.getTenantById(1), 'house tenant (id 1) exists after boot');
  unscoped.createUser(1, 'house@fsu.example', await password.hash(PW), 'House Owner', 'owner');
  unscoped.createUser(1, 'viewer@fsu.example', await password.hash(PW), 'House Viewer', 'viewer');
  house = client(base);
  assert.equal((await house.post('/api/auth/login', {
    email: 'house@fsu.example', password: PW,
  })).status, 200);
  viewer = client(base);
  assert.equal((await viewer.post('/api/auth/login', {
    email: 'viewer@fsu.example', password: PW,
  })).status, 200);

  other = client(base);
  const reg = await other.post('/api/auth/register', {
    companyName: 'Other Org', email: 'other@fsu.example', password: PW,
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));

  // Follow-up state in Manna: Alice sent, Bob queued, Carol dead-listed
  // (with a queued row too: dead-listed must win).
  const out = db.prepare(`
    INSERT INTO ses_outbox
      (dedupe_key, to_email, subject, template_key, consent_basis,
       verification_status, approval_ref, approved_by, status, created_at, sent_at)
    VALUES (?, ?, 'Welcome', 'fs-welcome', 'service', 'Good', 'test-ref', 'test', ?, ?, ?)`);
  out.run('k-alice', 'alice@outside.example', 'sent',
    '2026-12-13T10:00:00.000Z', '2026-12-13T10:01:00.000Z');
  out.run('k-bob', 'bob@outside.example', 'queued', '2026-12-14T10:00:00.000Z', null);
  out.run('k-carol', 'carol@privaterelay.appleid.com', 'queued',
    '2026-12-14T10:00:00.000Z', null);
  db.prepare(`
    INSERT INTO email_dead_list (email, reason, source, created_at)
    VALUES ('carol@privaterelay.appleid.com', 'bounce', 'ses_bounce', '2026-12-14T11:00:00.000Z')
  `).run();
});
after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.NEON_READONLY_DATABASE_URL;
  server.close();
});

test('gates: non-house 403, house viewer denied, anon 401, Neon never called', async () => {
  process.env.NEON_READONLY_DATABASE_URL = FAKE_URL;
  neonHandler = okNeon(ROWS);
  neonCalls = [];

  const denied = await other.get('/api/agents/faithshield-users');
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.equal(denied.json.error, 'house_only');
  assert.equal(denied.json.users, undefined);

  const view = await viewer.get('/api/agents/faithshield-users');
  assert.equal(view.status, 403, JSON.stringify(view.json));
  assert.equal(view.json.users, undefined);

  const anon = client(base);
  assert.equal((await anon.get('/api/agents/faithshield-users')).status, 401);
  assert.equal(neonCalls.length, 0, 'gated callers never reach Neon');
});

test('house admin, unconfigured: plain 503 unknown, no rows, no Neon call', async () => {
  delete process.env.NEON_READONLY_DATABASE_URL;
  neonCalls = [];
  const r = await house.get('/api/agents/faithshield-users');
  assert.equal(r.status, 503, JSON.stringify(r.json));
  assert.equal(r.json.error, 'neon_not_configured');
  assert.match(r.json.detail, /unknown \(not zero\)/);
  assert.equal(r.json.users, undefined, 'never placeholder rows');
  const probe = await house.get('/api/agents/faithshield-users?probe=1');
  assert.equal(probe.status, 503, 'probe reaches the gate so the tab can show plain unknown');
  assert.equal(neonCalls.length, 0);
});

test('house admin: rows mapped, follow-up joined, entitlement never paid', async () => {
  process.env.NEON_READONLY_DATABASE_URL = FAKE_URL;
  neonHandler = okNeon(ROWS);
  neonCalls = [];

  const logged = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => logged.push(a.join(' '));
  console.error = (...a) => logged.push(a.join(' '));
  console.warn = (...a) => logged.push(a.join(' '));
  let r;
  try {
    r = await house.get('/api/agents/faithshield-users');
  } finally {
    console.log = orig.log; console.error = orig.error; console.warn = orig.warn;
  }
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.total, 3);
  assert.equal(r.json.direct_emailable_matching, 2);
  assert.equal(r.json.limit, 50);
  assert.equal(r.json.offset, 0);
  assert.equal(r.json.users.length, 3);

  const byEmail = Object.fromEntries(r.json.users.map(u => [u.email, u]));
  const alice = byEmail['alice@outside.example'];
  assert.equal(alice.name, 'Alice Example');
  assert.equal(alice.signup_at, '2026-11-20T10:00:00.000Z');
  assert.equal(alice.source, 'unknown', 'no source column in current schema');
  assert.equal(alice.platform, 'unknown');
  assert.equal(alice.talked, true);
  assert.equal(alice.first_talk_at, '2026-11-20T11:00:00.000Z');
  assert.equal(alice.returned, true);
  assert.equal(alice.consent, 'not_recorded');
  assert.equal(alice.reminders_enabled, false, 'reminders is separate from consent');
  assert.equal(alice.entitlement.plan, 'pro');
  assert.equal(alice.entitlement.status, 'active');
  assert.equal(alice.entitlement.label, 'pro / active');
  assert.equal(alice.direct_emailable, true);
  assert.equal(alice.follow_up.state, 'sent');
  assert.equal(alice.follow_up.sent_count, 1);
  assert.equal(alice.follow_up.last_sent_at, '2026-12-13T10:01:00.000Z');

  const bob = byEmail['bob@outside.example'];
  assert.equal(bob.entitlement.is_trial, true);
  assert.equal(bob.reminders_enabled, null, 'absent column reads unknown, not false');
  assert.equal(bob.follow_up.state, 'queued');
  assert.equal(bob.follow_up.queued_count, 1);

  const carol = byEmail['carol@privaterelay.appleid.com'];
  assert.equal(carol.talked, false);
  assert.equal(carol.first_talk_at, null);
  assert.equal(carol.returned, false);
  assert.equal(carol.consent, 'not_recorded');
  assert.equal(carol.reminders_enabled, true);
  assert.equal(carol.entitlement.label, 'none recorded');
  assert.equal(carol.direct_emailable, false, 'Apple relay is not direct emailable');
  assert.equal(carol.follow_up.state, 'dead-listed', 'dead-listed beats queued');
  assert.equal(carol.follow_up.dead_reason, 'bounce');

  assert.ok(!JSON.stringify(r.json).toLowerCase().includes('receipt-paid')
    && !('paid' in alice) && !('paid' in alice.entitlement),
  'no receipt-paid claim anywhere in the payload');

  // The Neon call: validated endpoint, SELECT-only, parameterized.
  assert.equal(neonCalls.length, 1);
  assert.equal(neonCalls[0].url, 'https://ep-example-123.us-east-2.aws.neon.tech/sql');
  const sent = JSON.parse(neonCalls[0].init.body);
  neonPipe.assertSelectOnly(sent.query);
  assert.deepEqual(sent.params, ['', '%%', 50, 0]);

  const logText = logged.join('\n');
  for (const pii of ['alice@outside.example', 'Alice Example', 'carol@', 'fake-pass']) {
    assert.ok(!logText.includes(pii), `PII/credential never logged: ${pii}`);
  }
});

test('probe: counts only, no user rows leave on dashboard load', async () => {
  neonHandler = okNeon(ROWS);
  const r = await house.get('/api/agents/faithshield-users?probe=1');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.probe, true);
  assert.equal(r.json.total, 3);
  assert.equal(r.json.users, undefined);
  assert.ok(!JSON.stringify(r.json).includes('@'), 'no emails in the probe');
});

test('search parameterized with LIKE escapes; limit/offset capped', async () => {
  neonHandler = okNeon([]);
  neonCalls = [];
  const q = "a%_b' OR 1=1 --";
  const r = await house.get(
    `/api/agents/faithshield-users?q=${encodeURIComponent(q)}&limit=10000&offset=-5`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.limit, 100, 'limit capped at 100');
  assert.equal(r.json.offset, 0, 'negative offset floored at 0');
  assert.equal(r.json.total, 0);
  assert.deepEqual(r.json.users, []);

  const sent = JSON.parse(neonCalls[0].init.body);
  assert.ok(!sent.query.includes(q), 'search term never interpolated into SQL');
  assert.equal(sent.params[0], q);
  assert.equal(sent.params[1], "%a\\%\\_b' OR 1=1 --%", 'LIKE wildcards escaped');
  assert.deepEqual(sent.params.slice(2), [100, 0]);

  // Unit caps agree with the route.
  assert.deepEqual(neonPipe.clampUsersPage({ limit: 'abc', offset: 'x' }),
    { q: '', limit: 50, offset: 0 });
  assert.equal(neonPipe.clampUsersPage({ offset: 999999999 }).offset, 100000);
  assert.equal(neonPipe.clampUsersPage({ q: 'x'.repeat(500) }).q.length, 100);
});

test('feed down: plain 502, no placeholder rows, no PII logged', async () => {
  neonHandler = async () => ({
    ok: false, status: 500, json: async () => ({ message: 'boom alice@outside.example' }),
  });
  const logged = [];
  const origError = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  let r;
  try {
    r = await house.get('/api/agents/faithshield-users?q=alice');
  } finally {
    console.error = origError;
  }
  assert.equal(r.status, 502, JSON.stringify(r.json));
  assert.equal(r.json.feed_down, true);
  assert.equal(r.json.error, 'neon_feed_down');
  assert.match(r.json.detail, /HTTP 500/);
  assert.equal(r.json.users, undefined);
  assert.ok(!JSON.stringify(r.json).includes('alice@'), 'error body never echoed');
  assert.ok(!logged.join('\n').includes('alice'), 'search term/PII never logged');
});

test('query shape: SELECT-only, safe future columns, real-looking basis', () => {
  neonPipe.assertSelectOnly(neonPipe.USERS_QUERY);
  assert.match(neonPipe.USERS_QUERY, /display_email/);
  assert.match(neonPipe.USERS_QUERY, /blocked_underage_emails/);
  assert.match(neonPipe.USERS_QUERY, /demo\.local/);
  assert.match(neonPipe.USERS_QUERY, /to_jsonb\(u\)/);
  assert.match(neonPipe.USERS_QUERY, /signup_source/);
  assert.match(neonPipe.USERS_QUERY, /reminders_enabled/);
  assert.match(neonPipe.USERS_QUERY, /ILIKE \$2/);
  assert.match(neonPipe.USERS_QUERY, /LIMIT \$3::int OFFSET \$4::int/);
});

test('tab markup: hidden by default, probe-gated, escaped rendering', () => {
  const tpl = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'dashboard-template.html'), 'utf8');
  assert.match(tpl,
    /<button class="main-tab" data-tab="faithshield-users" id="tab-faithshield-users" style="display:none">[^<]*FaithShield Users<\/button>/,
    'tab button hidden by default with the FaithShield Users label');
  assert.match(tpl,
    /<div class="main-tab-panel" id="panel-faithshield-users" style="display:none">/,
    'panel hidden by default');
  assert.match(tpl, /\/api\/agents\/faithshield-users\?probe=1/,
    'visibility probe wired');
  assert.match(tpl, /<script src="\/js\/faithshield-users\.js"><\/script>/);

  const js = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'faithshield-users.js'), 'utf8');
  assert.match(js, /esc\(u\.name/, 'name escaped (XSS)');
  assert.match(js, /esc\(u\.email/, 'email escaped (XSS)');
  assert.match(js, /status === 503/, 'plain unknown state');
  assert.match(js, /status === 502/, 'plain feed-down state');
  assert.match(js, /not receipt-paid/, 'entitlement labelled honestly');
  assert.ok(!/csv|fsu-export|createObjectURL/i.test(js),
    'no export path on the tab');
});
