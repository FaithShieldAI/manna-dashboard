'use strict';
/**
 * Neon read-only pipe (Michael's order, 2026-12-15; follow-up chain
 * Step 1): live FaithShield user counts in the morning read.
 *
 * Proof points, all with an injected fetch (no network, no real
 * credential): counts math reconciles with the Dec 6 census basis,
 * the query sent is SELECT-only to the validated neon.tech endpoint,
 * no PII is stored or shown even if a response carried extra fields,
 * not-configured is a plain available:false line with no zeros,
 * feed-down records an agent run and keeps the last true counts
 * stamped, a stale snapshot is stamped stale, the worker refreshes
 * before compile and a refresh failure never kills the compile, and
 * the refresh route is house owner/admin only (non-house 403).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer, client } = require('./helpers');

const PW = 'pass' + 'word-1234';
// Fake credential for shape only; never a real value.
const FAKE_URL = 'postgresql://readonly_role:fake-pass@ep-example-123-pooler.us-east-2.aws.neon.tech/faithshield?sslmode=require';
const ENV = { NEON_READONLY_DATABASE_URL: FAKE_URL };

// Dec 6 census-shaped row: 124 total, 109 real-looking, 87 talked,
// 22 never, 35 pro entitlement flags, 93 direct emailable.
const CENSUS_ROW = {
  total_users: 124,
  real_looking_users: 109,
  signups_24h: 1,
  signups_7d: 5,
  signups_30d: 12,
  talked_ever: 87,
  never_talked: 22,
  first_talk_24h: 1,
  first_talk_7d: 4,
  active_7d: 20,
  active_30d: 45,
  talked_once_not_returned: 15,
  entitlement_trial: 11,
  entitlement_pro: 35,
  direct_emailable: 93,
};

setupTestEnv();
delete process.env.NEON_READONLY_DATABASE_URL;

let server, base, db, house, other, neonPipe, agentsLib;

function clearPipeState() {
  db.prepare('DELETE FROM neon_snapshots').run();
  db.prepare("DELETE FROM agent_runs WHERE agent = 'neon_pipe'").run();
}

function okFetch(row, capture) {
  return async (url, init) => {
    if (capture) { capture.url = url; capture.init = init; }
    return {
      ok: true,
      status: 200,
      json: async () => ({ rows: [row], rowCount: 1 }),
    };
  };
}

before(async () => {
  ({ server, base } = await startServer());
  ({ db } = require('../src/db'));
  neonPipe = require('../src/lib/agents/neonPipe');
  agentsLib = require('../src/lib/agents/phase1');

  const { unscoped } = require('../src/db');
  const password = require('../src/lib/password');
  assert.ok(unscoped.getTenantById(1), 'house tenant (id 1) exists after boot');
  unscoped.createUser(1, 'house@neon.example', await password.hash(PW), 'House Owner', 'owner');
  house = client(base);
  const login = await house.post('/api/auth/login', {
    email: 'house@neon.example', password: PW,
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));

  other = client(base);
  const reg = await other.post('/api/auth/register', {
    companyName: 'Other Org', email: 'other@neon.example', password: PW,
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
});
after(async () => { server.close(); });

test('migration 044: neon_snapshots exists', () => {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'neon_snapshots'"
  ).get();
  assert.ok(row, 'neon_snapshots exists');
  const v = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v;
  assert.ok(v >= 44, `migration version ${v}`);
});

test('counts math: census row reconciles, free and excluded derived', () => {
  const counts = neonPipe.parseCountsRow({ ...CENSUS_ROW });
  assert.equal(counts.entitlement_free, 109 - 35 - 11);
  assert.equal(counts.excluded_demo_house, 124 - 109);
  assert.equal(counts.talked_ever + counts.never_talked, counts.real_looking_users);
  assert.equal(
    counts.entitlement_pro + counts.entitlement_trial + counts.entitlement_free,
    counts.real_looking_users);
  // Inconsistent or non-count rows are refused, never stored.
  assert.throws(() => neonPipe.parseCountsRow({ ...CENSUS_ROW, never_talked: 23 }),
    /inconsistent/);
  assert.throws(() => neonPipe.parseCountsRow({ ...CENSUS_ROW, talked_ever: 'many' }),
    /not a count/);
  assert.throws(() => neonPipe.parseCountsRow({ total_users: 1 }), /not a count/);
});

test('connection validation: neon.tech host and ssl required, value never echoed', () => {
  const { endpoint } = neonPipe.parseConnection(FAKE_URL);
  assert.equal(endpoint, 'https://ep-example-123.us-east-2.aws.neon.tech/sql',
    'pooler label stripped for the HTTP endpoint');
  const bad = [
    'postgresql://u:p@db.example.com/app?sslmode=require',
    'postgresql://u:p@ep-x.aws.neon.tech/app?sslmode=disable',
    'postgresql://u:p@ep-x.aws.neon.tech/app',
    'https://ep-x.aws.neon.tech/app?sslmode=require',
    'not a url at all',
  ];
  for (const value of bad) {
    assert.throws(() => neonPipe.parseConnection(value), (e) => {
      assert.ok(!e.message.includes('fake-pass') && !e.message.includes(value),
        'error must not echo the credential');
      return true;
    });
  }
});

test('query is SELECT-only and aggregate-shaped', () => {
  neonPipe.assertSelectOnly(neonPipe.COUNTS_QUERY);
  assert.match(neonPipe.COUNTS_QUERY, /blocked_underage_emails/);
  assert.match(neonPipe.COUNTS_QUERY, /demo\.local/);
  assert.match(neonPipe.COUNTS_QUERY, /privaterelay\.appleid\.com/);
  assert.ok(!/\bselect\s+u\.name\b/i.test(neonPipe.COUNTS_QUERY),
    'names are never selected');
  assert.throws(() => neonPipe.assertSelectOnly('DELETE FROM users'), /non-SELECT/);
  assert.throws(() => neonPipe.assertSelectOnly('SELECT 1; DROP TABLE users'), /non-SELECT/);
});

test('not configured: plain available:false line, no zeros, no run record', async () => {
  clearPipeState();
  const result = await neonPipe.refreshNeonSnapshot(db, { env: {} });
  assert.deepEqual(
    { ok: result.ok, configured: result.configured },
    { ok: false, configured: false });
  const section = neonPipe.faithshieldUsersSection(db, new Date(), {});
  assert.equal(section.available, false);
  assert.equal(section.configured, false);
  assert.equal(section.total_users, undefined, 'never placeholder zeros');
  assert.match(section.line, /not configured yet/);
  assert.match(section.line, /unknown \(not zero\)/);
  const runs = db.prepare(
    "SELECT COUNT(*) AS n FROM agent_runs WHERE agent = 'neon_pipe'").get().n;
  assert.equal(runs, 0, 'not-configured never alarms as a run');

  // Compile carries the plain line and does not mark it feed down.
  const payload = agentsLib.compileMorningRead(db, { tenantId: 1, env: {} });
  const fsSection = payload.night_movement.faithshield_users;
  assert.equal(fsSection.available, false);
  assert.ok(payload.lines.some(l => l.includes('Neon pipe is not configured yet')));
  assert.ok(!payload.feed_down_lines.some(l => l.includes('Neon pipe is not configured')),
    'not-configured is not a feed failure');
});

test('refresh success: snapshot stored counts-only, PII dropped, section true', async () => {
  clearPipeState();
  const capture = {};
  const rowWithPii = {
    ...CENSUS_ROW,
    email: 'secret-person@outside.example',
    name: 'Secret Person',
  };
  const result = await neonPipe.refreshNeonSnapshot(db, {
    env: ENV, fetchFn: okFetch(rowWithPii, capture),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(capture.url, 'https://ep-example-123.us-east-2.aws.neon.tech/sql');
  assert.equal(capture.init.method, 'POST');
  assert.equal(capture.init.headers['Neon-Connection-String'], FAKE_URL);
  const sent = JSON.parse(capture.init.body);
  neonPipe.assertSelectOnly(sent.query);
  assert.deepEqual(sent.params, []);

  const stored = db.prepare(
    'SELECT captured_at, counts_json FROM neon_snapshots ORDER BY id DESC LIMIT 1').get();
  assert.ok(stored, 'snapshot stored');
  assert.ok(!stored.counts_json.includes('@'), 'no email stored');
  assert.ok(!stored.counts_json.includes('Secret'), 'no name stored');
  const counts = JSON.parse(stored.counts_json);
  assert.equal(counts.total_users, 124);
  assert.equal(counts.direct_emailable, 93);
  assert.equal(counts.email, undefined);

  const run = db.prepare(
    "SELECT status FROM agent_runs WHERE agent = 'neon_pipe' ORDER BY id DESC LIMIT 1").get();
  assert.equal(run.status, 'ok');

  const section = neonPipe.faithshieldUsersSection(db, new Date(), ENV);
  assert.equal(section.available, true);
  assert.equal(section.stale, false);
  assert.equal(section.real_looking_users, 109);
  assert.equal(section.talked_once_not_returned, 15);
  assert.match(section.line, /109 real-looking accounts \(124 total/);
  assert.match(section.line, /Entitlement flags \(not receipt-paid\): pro 35/);
  assert.match(section.line, /Direct emailable: 93/);
  assert.ok(!JSON.stringify(section).includes('@'), 'no PII in the section');

  const payload = agentsLib.compileMorningRead(db, { tenantId: 1, env: ENV });
  assert.equal(payload.night_movement.faithshield_users.talked_ever, 87);
  assert.ok(payload.lines.some(l => l.startsWith('FaithShield users (Neon,')));
});

test('feed down: failure records a run, section keeps last true counts stamped', async () => {
  // Snapshot from the previous test stands; now Neon fails.
  const failFetch = async () => ({
    ok: false, status: 500, json: async () => ({ message: 'boom' }),
  });
  const result = await neonPipe.refreshNeonSnapshot(db, { env: ENV, fetchFn: failFetch });
  assert.equal(result.ok, false);
  assert.equal(result.feed_down, true);
  assert.match(result.error, /HTTP 500/);
  assert.ok(!result.error.includes('fake-pass'));

  const run = db.prepare(
    "SELECT status, detail_json FROM agent_runs WHERE agent = 'neon_pipe' ORDER BY id DESC LIMIT 1").get();
  assert.equal(run.status, 'feed_down');
  assert.ok(!run.detail_json.includes('fake-pass'), 'credential never recorded');

  const section = neonPipe.faithshieldUsersSection(db, new Date(), ENV);
  assert.equal(section.feed_down, true);
  assert.equal(section.last_true.total_users, 124);
  assert.equal(section.last_true_at, section.captured_at);
  assert.match(section.line, /^Feed down: FaithShield users\./);
  assert.match(section.line, /last true counts/);

  // Compile still succeeds and names the feed down plainly.
  const payload = agentsLib.compileMorningRead(db, { tenantId: 1, env: ENV });
  assert.equal(payload.ok, true);
  assert.equal(payload.night_movement.faithshield_users.feed_down, true);
  assert.ok(payload.feed_down_lines.some(l => l.startsWith('Feed down: FaithShield users')));
});

test('feed down with no snapshot yet: nothing shown, no zeros', async () => {
  clearPipeState();
  const section = neonPipe.faithshieldUsersSection(db, new Date(), ENV);
  assert.equal(section.available, false);
  assert.equal(section.feed_down, true);
  assert.equal(section.total_users, undefined);
  assert.match(section.line, /no counts snapshot has landed yet/);

  const throwing = async () => { throw new Error('socket hang up at ep-example'); };
  const result = await neonPipe.refreshNeonSnapshot(db, { env: ENV, fetchFn: throwing });
  assert.equal(result.ok, false);
  assert.ok(!result.error.includes('ep-example'), 'host detail not recorded');
});

test('timeout: a hung Neon call fails plainly inside the leash', async () => {
  const hung = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const result = await neonPipe.refreshNeonSnapshot(db, {
    env: ENV, fetchFn: hung, timeoutMs: 50,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out after 50ms/);
});

test('stale: snapshot over 60 minutes is stamped stale in section and compile', async () => {
  clearPipeState();
  const counts = neonPipe.parseCountsRow({ ...CENSUS_ROW });
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO neon_snapshots (captured_at, counts_json) VALUES (?, ?)')
    .run(twoHoursAgo, JSON.stringify(counts));

  const section = neonPipe.faithshieldUsersSection(db, new Date(), ENV);
  assert.equal(section.available, true);
  assert.equal(section.stale, true);
  assert.equal(section.captured_at, twoHoursAgo);
  assert.match(section.line, /Stale: no Neon snapshot inside 60 minutes/);

  const payload = agentsLib.compileMorningRead(db, { tenantId: 1, env: ENV });
  assert.equal(payload.night_movement.faithshield_users.stale, true);
  assert.ok(payload.feed_down_lines.some(l => l.includes('Stale: no Neon snapshot')));
});

test('worker: refresh runs before compile; refresh failure never kills compile', async () => {
  const { startAgentTeamWorker } = require('../src/workers/agentTeamWorker');
  const order = [];
  const worker = startAgentTeamWorker({
    force: true,
    env: ENV,
    firstDelayMs: 60000,
    intervalMs: 60000,
    log: { log() {}, error() {} },
    neonRefreshFn: async () => {
      order.push('refresh');
      return { ok: false, feed_down: true, error: 'HTTP 500' };
    },
    compileFn: async () => {
      order.push('compile');
      return { read_date: 'test', feed_down_lines: ['Feed down: FaithShield users.'] };
    },
  });
  const result = await worker.cycle();
  worker.stop();
  assert.equal(result.ok, true, 'compile survives a feed-down refresh');
  assert.deepEqual(order, ['refresh', 'compile']);

  // Env unset: no refresh is attempted at all.
  const order2 = [];
  const worker2 = startAgentTeamWorker({
    force: true,
    env: {},
    firstDelayMs: 60000,
    intervalMs: 60000,
    log: { log() {}, error() {} },
    neonRefreshFn: async () => { order2.push('refresh'); return { ok: true }; },
    compileFn: async () => {
      order2.push('compile');
      return { read_date: 'test', feed_down_lines: [] };
    },
  });
  await worker2.cycle();
  worker2.stop();
  assert.deepEqual(order2, ['compile']);
});

test('route: non-house 403, house gets plain not-configured 503', async () => {
  delete process.env.NEON_READONLY_DATABASE_URL;
  const denied = await other.post('/api/agents/neon-refresh', {});
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.equal(denied.json.error, 'house_only');

  const anon = client(base);
  const anonRes = await anon.post('/api/agents/neon-refresh', {});
  assert.ok([401, 403].includes(anonRes.status), `anon status ${anonRes.status}`);

  const res = await house.post('/api/agents/neon-refresh', {});
  assert.equal(res.status, 503, JSON.stringify(res.json));
  assert.equal(res.json.error, 'neon_not_configured');
  assert.match(res.json.detail, /unknown \(not zero\)/);
});
