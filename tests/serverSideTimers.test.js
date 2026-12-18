'use strict';
/**
 * Server-side timers (2026-12-17): Armor Bearer pull and sign-up
 * alert backstop inside Manna, replacing Muse crons. Proof: gates
 * default off, pull classifies under the counting rule and stores,
 * failure counts without overwriting last good counts, token rides
 * the header never the URL, backstop seeds without flooding, alerts
 * a missed real sign-up once, never alerts walk tenants, and a
 * stubbed alert is owed, not sent. Claude check items 1 and 5:
 * seeding survives instant-path rows already present (40 old users,
 * zero alerts, zero queued, stubbed variant too), and the 12th AB
 * failure alerts Michael once with the failure line in the morning
 * read, no repeat at 13, re-alert only after recovery.
 * Red team pass 1 (2026-12-17) adds: corrupt/missing-column seeding
 * marker, grace edges, user created during seeding, reused user id,
 * gate flipped twice, stubbed above/below cutoff, walk slug case,
 * concurrent passes/pulls, throwing mailer/SES probe, poison
 * attribution table, unreadable created_at, backlog cap, recovery
 * mid-alert, and morning-read no-table/no-row/stale/corrupt states.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer } = require('./helpers');

setupTestEnv();
let server, db;
before(async () => {
  ({ server } = await startServer());
  ({ db } = require('../src/db'));
});
after(async () => { server.close(); });

const abPull = require('../src/lib/abSyncPull');
const backstop = require('../src/lib/signupAlertBackstop');
const { readAbCounts } = require('../src/lib/abAffiliates');

const TOKEN = 'test-ab-read-token-0123456789abcdef01';

function doorFetch(list, capture) {
  return async (url, opts) => {
    if (capture) { capture.url = url; capture.headers = opts.headers; }
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true, generated_at: new Date().toISOString(),
        affiliates: { list },
      }),
    };
  };
}

test('gates default off: no pull, no backstop without env flags', async () => {
  assert.equal(abPull.abSyncPullEnabled({}), false);
  assert.equal(abPull.abSyncPullEnabled({ AB_SYNC_PULL: '1' }), false);
  assert.equal(abPull.abSyncPullEnabled({ AB_SYNC_PULL: '1', AB_READ_TOKEN: TOKEN }), true);
  assert.equal(backstop.backstopEnabled({}), false);
  const r = await abPull.pullAbCounts({ db, env: {}, fetchFn: doorFetch([]) });
  assert.equal(r.skipped, true);
  const b = await backstop.runSignupAlertBackstop({ db, env: {} });
  assert.equal(b.skipped, true);
});

test('pull stores classified counts, token in header only', async () => {
  const capture = {};
  const list = [
    { name: 'Real One', email: 'real@church.org', status: 'approved' },
    { name: 'Real Two', email: 'two@church.org', status: 'pending' },
    { name: 'QA Test', email: 'qa-test@church.org', status: 'approved' },
    { name: 'Second', email: 'mikemixer2002@gmail.com', status: 'pending' },
  ];
  const r = await abPull.pullAbCounts({
    db, env: { AB_SYNC_PULL: '1', AB_READ_TOKEN: TOKEN },
    fetchFn: doorFetch(list, capture),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { approved: 1, pending: 1, rejected: 0, excluded: 2, raw_total: 4 });
  assert.equal(capture.headers['X-AB-Read-Key'], TOKEN);
  assert.ok(!capture.url.includes(TOKEN), 'token never in URL');
  const stored = readAbCounts();
  assert.equal(stored.approved, 1);
  assert.equal(stored.fresh, true);
  assert.equal(abPull.readAbSyncState(db).consecutiveFailures, 0);
});

test('failed pull counts, keeps last good counts, alert at 12', async () => {
  const failFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const env = { AB_SYNC_PULL: '1', AB_READ_TOKEN: TOKEN };
  const sent = [];
  const mailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'x' }; },
  };
  for (let i = 0; i < 12; i++) {
    const r = await abPull.pullAbCounts({ db, env, fetchFn: failFetch, mailer });
    assert.equal(r.ok, false);
  }
  const state = abPull.readAbSyncState(db);
  assert.equal(state.consecutiveFailures, 12);
  assert.equal(state.alertDue, true);
  assert.equal(sent.length, 1, 'threshold crossing alerts Michael once');
  assert.equal(sent[0].to, 'michael@faithshield.ai');
  assert.equal(state.alertStatus, 'sent');
  assert.equal(readAbCounts().approved, 1, 'last good counts untouched');
  const ok = await abPull.pullAbCounts({ db, env, fetchFn: doorFetch([
    { name: 'Real One', email: 'real@church.org', status: 'approved' },
  ]) });
  assert.equal(ok.ok, true);
  assert.equal(abPull.readAbSyncState(db).consecutiveFailures, 0);
});

test('non-https or credentialed door URL refused', async () => {
  const r = await abPull.pullAbCounts({
    db,
    env: { AB_SYNC_PULL: '1', AB_READ_TOKEN: TOKEN, AB_READ_DOOR_URL: 'http://example.com/door' },
    fetchFn: doorFetch([]),
    mailer: { isSesConfigured: () => false, sendMail: async () => ({ ok: true, stubbed: true }) },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /https/);
});

function seedUser(slug, email, createdAt) {
  const t = db.prepare(
    'INSERT INTO tenants (name, slug, plan, created_at) VALUES (?, ?, ?, ?)'
  ).run(slug, slug, 'starter', createdAt);
  const u = db.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(t.lastInsertRowid, email, 'x', email, createdAt);
  return u.lastInsertRowid;
}

test('backstop seeds first run, then alerts missed real signup once, never walk', async () => {
  const old = new Date(Date.now() - 86400000).toISOString();
  seedUser('existing-org', 'old@existing.example', old);
  const sent = [];
  const mailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'x' }; },
  };
  const env = { SIGNUP_ALERT_BACKSTOP: '1' };
  const seed = await backstop.runSignupAlertBackstop({ db, env, mailer });
  assert.ok(seed.seeded >= 1);
  assert.equal(sent.length, 0, 'no flood on first run');

  const missedAt = new Date(Date.now() - 3600000).toISOString();
  seedUser('missed-org', 'missed@real.example', missedAt);
  seedUser('walk-test-org', 'walk@real.example', missedAt);
  const r1 = await backstop.runSignupAlertBackstop({ db, env, mailer });
  assert.equal(r1.alerted, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'michael@faithshield.ai');
  assert.match(sent[0].text, /missed@real\.example/);
  const r2 = await backstop.runSignupAlertBackstop({ db, env, mailer });
  assert.equal(r2.alerted, 0, 'never double-alerts');
  assert.equal(sent.length, 1);
});

test('stubbed alert is owed, retried only when a real pipe exists', async () => {
  const at = new Date(Date.now() - 3600000).toISOString();
  const uid = seedUser('stubbed-org', 'stubbed@real.example', at);
  backstop.recordInstantAlert(db, uid, { ok: true, stubbed: true });
  const env = { SIGNUP_ALERT_BACKSTOP: '1' };
  let calls = 0;
  const noPipe = {
    isSesConfigured: () => false,
    sendMail: async () => { calls += 1; return { ok: true, stubbed: true }; },
  };
  const r1 = await backstop.runSignupAlertBackstop({ db, env, mailer: noPipe });
  assert.equal(calls, 0, 'no retry into a stub');
  assert.ok(r1.pending >= 1);
  const row = db.prepare('SELECT status FROM signup_alert_state WHERE user_id = ?').get(uid);
  assert.equal(row.status, 'stubbed');
  const withPipe = {
    isSesConfigured: () => true,
    sendMail: async () => ({ ok: true, stubbed: false, id: 'y' }),
  };
  const r2 = await backstop.runSignupAlertBackstop({ db, env, mailer: withPipe });
  assert.equal(r2.alerted, 1);
  assert.equal(
    db.prepare('SELECT status FROM signup_alert_state WHERE user_id = ?').get(uid).status,
    'sent');
});

// ---------------------------------------------------------------------------
// Claude check items 1 and 5 (2026-12-17): seeding must not be skipped
// by instant-path rows, and 12 AB failures must alert a human and show
// in the morning read.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { compileMorningRead, abAffiliatesSection } = require('../src/lib/agents/phase1');

/** Isolated DB with just the tables the backstop touches, schema from
 * migration 049 itself, so seeding state starts truly unseeded. */
function makeBackstopDb() {
  const idb = new DatabaseSync(':memory:');
  idb.exec(`
    CREATE TABLE tenants (id INTEGER PRIMARY KEY, name TEXT, slug TEXT, plan TEXT, created_at TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, tenant_id INTEGER, email TEXT,
      password_hash TEXT, display_name TEXT, created_at TEXT);
    CREATE TABLE signup_events (id INTEGER PRIMARY KEY, user_id INTEGER,
      referrer TEXT, landing_path TEXT, session_id TEXT);
    CREATE TABLE site_visits (id INTEGER PRIMARY KEY, session_id TEXT, path TEXT);
    INSERT INTO tenants (id, name, slug, plan, created_at)
      VALUES (1, 'Old Org', 'old-org', 'starter', '2026-01-01T00:00:00.000Z');
  `);
  idb.exec(fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8'));
  return idb;
}

function seedOldUsers(idb, count) {
  const old = new Date(Date.now() - 30 * 86400000).toISOString();
  const ins = idb.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, display_name, created_at) VALUES (1, ?, ?, ?, ?)'
  );
  const ids = [];
  for (let i = 1; i <= count; i++) {
    ids.push(ins.run(`old${i}@existing.example`, 'x', `Old ${i}`, old).lastInsertRowid);
  }
  return ids;
}

test('gate turned on after instant rows exist: 40 old users, zero alerts, zero queued, new signup alerts once', async () => {
  const idb = makeBackstopDb();
  const ids = seedOldUsers(idb, 40);
  // Instant path already wrote rows while the gate was off: one sent,
  // one stubbed. Neither may satisfy or skip seeding.
  backstop.recordInstantAlert(idb, ids[39], { ok: true, stubbed: false });
  backstop.recordInstantAlert(idb, ids[38], { ok: true, stubbed: true });
  const sent = [];
  const mailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'x' }; },
  };
  const env = { SIGNUP_ALERT_BACKSTOP: '1' };

  const seed = await backstop.runSignupAlertBackstop({ db: idb, env, mailer });
  assert.equal(seed.seeded, 38, 'every old user without a state row is seeded seen');
  assert.equal(seed.cutoffUserId, ids[39]);
  assert.equal(seed.alerted, 0);
  assert.equal(seed.stubbed, 0);
  assert.equal(seed.pending, 0, 'old stubbed row is not queued');
  assert.equal(sent.length, 0, 'no flood when the gate flips on');

  const again = await backstop.runSignupAlertBackstop({ db: idb, env, mailer });
  assert.equal(again.alerted, 0);
  assert.equal(again.pending, 0, 'old stubbed row stays unqueued with a pipe present');
  assert.equal(sent.length, 0);

  // A genuinely new sign-up after seeding, instant path left no record.
  const at = new Date(Date.now() - 3600000).toISOString();
  const newId = idb.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, display_name, created_at) VALUES (1, ?, ?, ?, ?)'
  ).run('new@real.example', 'x', 'New Person', at).lastInsertRowid;
  assert.ok(newId > seed.cutoffUserId);
  const r = await backstop.runSignupAlertBackstop({ db: idb, env, mailer });
  assert.equal(r.alerted, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'michael@faithshield.ai');
  assert.match(sent[0].text, /new@real\.example/);
  const r2 = await backstop.runSignupAlertBackstop({ db: idb, env, mailer });
  assert.equal(r2.alerted, 0, 'new signup alerts exactly once');
  assert.equal(sent.length, 1);
  idb.close();
});

test('stubbed mail at gate flip: 40 old users are not queued', async () => {
  const idb = makeBackstopDb();
  const ids = seedOldUsers(idb, 40);
  backstop.recordInstantAlert(idb, ids[39], { ok: true, stubbed: true });
  const calls = [];
  const stubMailer = {
    isSesConfigured: () => false,
    sendMail: async (m) => { calls.push(m); return { ok: true, stubbed: true }; },
  };
  const env = { SIGNUP_ALERT_BACKSTOP: '1' };

  const seed = await backstop.runSignupAlertBackstop({ db: idb, env, mailer: stubMailer });
  assert.equal(seed.seeded, 39);
  assert.equal(seed.alerted, 0);
  assert.equal(seed.stubbed, 0);
  assert.equal(seed.pending, 0, 'nothing queued while mail is stubbed');
  assert.equal(calls.length, 0, 'no send attempted into the stub');

  const again = await backstop.runSignupAlertBackstop({ db: idb, env, mailer: stubMailer });
  assert.equal(again.pending, 0);
  assert.equal(calls.length, 0);
  const stubbedRows = idb.prepare(
    "SELECT COUNT(*) AS n FROM signup_alert_state WHERE status = 'stubbed'"
  ).get().n;
  assert.equal(stubbedRows, 1, 'only the pre-existing instant row, no new queue entries');

  // Even once a real pipe exists, the old users stay unalerted.
  const sent = [];
  const pipeMailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'y' }; },
  };
  const later = await backstop.runSignupAlertBackstop({ db: idb, env, mailer: pipeMailer });
  assert.equal(later.alerted, 0);
  assert.equal(later.pending, 0);
  assert.equal(sent.length, 0);
  idb.close();
});

const AB_ENV = { AB_SYNC_PULL: '1', AB_READ_TOKEN: TOKEN };
const failFetch503 = async () => ({ ok: false, status: 503, json: async () => ({}) });

async function resetAbSync(mailer) {
  const ok = await abPull.pullAbCounts({
    db, env: AB_ENV, mailer,
    fetchFn: doorFetch([{ name: 'Real One', email: 'real@church.org', status: 'approved' }]),
  });
  assert.equal(ok.ok, true);
  assert.equal(abPull.readAbSyncState(db).consecutiveFailures, 0);
  assert.notEqual(abPull.readAbSyncState(db).alertStatus, 'sent');
}

test('12th AB failure alerts once and morning read carries the failure line; 13th does not repeat', async () => {
  const sent = [];
  const mailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'x' }; },
  };
  await resetAbSync(mailer);

  for (let i = 0; i < 11; i++) {
    const r = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer });
    assert.equal(r.alert, null, `no alert at failure ${i + 1}`);
  }
  assert.equal(sent.length, 0);
  // Below threshold: count shown in the section line, no alarm line.
  let payload = compileMorningRead(db, { tenantId: 1 });
  let section = payload.night_movement.ab_affiliates;
  assert.equal(section.sync_consecutive_failures, 11);
  assert.equal(section.sync_alert_due, false);
  assert.match(section.line, /11 straight failed pulls, below the alert threshold of 12/);
  assert.ok(!payload.feed_down_lines.some((l) => /sync is failing/.test(l)),
    'below threshold is not a feed-down alarm');

  const twelfth = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer });
  assert.deepEqual(twelfth.alert, { attempted: true, sent: true, stubbed: false });
  assert.equal(sent.length, 1, '12th failure alerts Michael once');
  assert.equal(sent[0].to, 'michael@faithshield.ai');
  assert.match(sent[0].subject, /12 straight failures/);
  assert.match(sent[0].text, /read door HTTP 503/);

  payload = compileMorningRead(db, { tenantId: 1 });
  section = payload.night_movement.ab_affiliates;
  assert.equal(section.sync_consecutive_failures, 12);
  assert.equal(section.sync_alert_due, true);
  assert.equal(section.sync_alert_status, 'sent');
  assert.ok(payload.feed_down_lines.some(
    (l) => /Armor Bearer sync is failing: 12 straight failed pulls/.test(l)),
  'morning read feed-down lines carry the failure');
  assert.ok(payload.lines.some(
    (l) => /Armor Bearer sync is failing: 12 straight failed pulls/.test(l)),
  'morning read lines carry the failure');

  const thirteenth = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer });
  assert.equal(thirteenth.consecutiveFailures, 13);
  assert.equal(thirteenth.alert, null, 'no repeat alert after the crossing');
  assert.equal(sent.length, 1);

  // Recovery clears the alert record; a new run of 12 alerts again.
  await resetAbSync(mailer);
  payload = compileMorningRead(db, { tenantId: 1 });
  assert.equal(payload.night_movement.ab_affiliates.sync_line, null);
  assert.ok(!payload.feed_down_lines.some((l) => /sync is failing/.test(l)),
    'recovered sync leaves the morning read clean');
  for (let i = 0; i < 12; i++) {
    await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer });
  }
  assert.equal(sent.length, 2, 're-alerts after recovery and a new 12');
  await resetAbSync(mailer);
});

test('stubbed AB failure alert is owed, retried only once a real pipe exists', async () => {
  const stubCalls = [];
  const stubMailer = {
    isSesConfigured: () => false,
    sendMail: async (m) => { stubCalls.push(m); return { ok: true, stubbed: true }; },
  };
  await resetAbSync(stubMailer);
  let r;
  for (let i = 0; i < 12; i++) {
    r = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: stubMailer });
  }
  assert.deepEqual(r.alert, { attempted: true, sent: false, stubbed: true });
  assert.equal(stubCalls.length, 1, 'crossing attempted once into the stub');
  assert.equal(abPull.readAbSyncState(db).alertStatus, 'stubbed',
    'stubbed is recorded as owed, never as sent');

  r = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: stubMailer });
  assert.equal(r.alert.attempted, false);
  assert.equal(r.alert.owed, true);
  assert.equal(stubCalls.length, 1, 'no retry into the stub every cycle');

  const sent = [];
  const pipeMailer = {
    isSesConfigured: () => true,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: false, id: 'z' }; },
  };
  r = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: pipeMailer });
  assert.deepEqual(r.alert, { attempted: true, sent: true, stubbed: false });
  assert.equal(sent.length, 1, 'owed alert sends once the pipe exists');
  assert.equal(abPull.readAbSyncState(db).alertStatus, 'sent');
  r = await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: pipeMailer });
  assert.equal(r.alert, null);
  assert.equal(sent.length, 1, 'and never repeats');
  await resetAbSync(pipeMailer);
});

// ---------------------------------------------------------------------------
// Red team pass 1 (2026-12-17): adversarial seeding/alert/morning-read
// cases. Each test names the failure it reproduced before the fix.
// ---------------------------------------------------------------------------

const RT_ENV = { SIGNUP_ALERT_BACKSTOP: '1' };
const RT_OLD = () => new Date(Date.now() - 30 * 86400000).toISOString();
const RT_HOUR_AGO = () => new Date(Date.now() - 3600000).toISOString();

function rtUser(idb, email, createdAt, tenantId = 1) {
  return idb.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(tenantId, email, 'x', email, createdAt).lastInsertRowid;
}
function rtMailer(sent, ready = true) {
  return {
    isSesConfigured: () => ready,
    sendMail: async (m) => { sent.push(m); return { ok: true, stubbed: !ready }; },
  };
}

test('red team: marker with null/text/negative cutoff re-seeds, never floods', async () => {
  for (const badCutoff of [null, 'abc', -3, 2.5]) {
    const idb = makeBackstopDb();
    // Earlier-draft marker table without NOT NULL/CHECK on the cutoff.
    idb.exec('DROP TABLE signup_alert_backstop_state');
    idb.exec(`CREATE TABLE signup_alert_backstop_state (
      id INTEGER PRIMARY KEY, seeded_at TEXT, cutoff_user_id)`);
    seedOldUsers(idb, 5);
    idb.prepare('INSERT INTO signup_alert_backstop_state VALUES (1, ?, ?)')
      .run(RT_OLD(), badCutoff);
    const sent = [];
    const r = await backstop.runSignupAlertBackstop(
      { db: idb, env: RT_ENV, mailer: rtMailer(sent) });
    assert.equal(r.alerted, 0, `cutoff ${badCutoff} must not flood`);
    assert.equal(r.pending, 0);
    assert.equal(sent.length, 0);
    assert.equal(r.cutoffUserId, 5, 're-seeded against current users');
    const again = await backstop.runSignupAlertBackstop(
      { db: idb, env: RT_ENV, mailer: rtMailer(sent) });
    assert.equal(again.alerted, 0);
    assert.equal(sent.length, 0);
    idb.close();
  }
});

test('red team: marker table missing cutoff column seeds instead of skipping forever', async () => {
  const idb = makeBackstopDb();
  idb.exec('DROP TABLE signup_alert_backstop_state');
  idb.exec('CREATE TABLE signup_alert_backstop_state (id INTEGER PRIMARY KEY, seeded_at TEXT)');
  seedOldUsers(idb, 3);
  idb.prepare('INSERT INTO signup_alert_backstop_state VALUES (1, ?)').run(RT_OLD());
  const sent = [];
  const r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer(sent) });
  assert.equal(r.skipped, undefined, 'must not skip forever');
  assert.equal(r.alerted, 0);
  assert.equal(r.cutoffUserId, 3);
  assert.equal(sent.length, 0);
  idb.close();
});

test('red team: valid cutoff with garbage seeded_at keeps cutoff, no flood', async () => {
  const idb = makeBackstopDb();
  const ids = seedOldUsers(idb, 4);
  idb.prepare('INSERT INTO signup_alert_backstop_state VALUES (1, ?, ?)')
    .run('not-a-date', ids[3]);
  const sent = [];
  const r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer(sent) });
  assert.equal(r.alerted, 0);
  assert.equal(sent.length, 0);
  idb.close();
});

test('red team: grace edge at seeding, young user below cutoff still alerts', async () => {
  const idb = makeBackstopDb();
  const t0 = Date.now();
  rtUser(idb, 'old1@x.example', RT_OLD());
  // Young at seeding but below the cutoff a higher old id creates:
  // genuinely new, must not be stamped seen or cutoff-skipped.
  const young = rtUser(idb, 'young@x.example', new Date(t0 - 60000).toISOString());
  rtUser(idb, 'old2@x.example', RT_OLD());
  const sent = [];
  const m = rtMailer(sent);
  const seed = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: m, nowMs: t0 });
  assert.equal(seed.cutoffUserId, 3);
  assert.equal(sent.length, 0);
  const r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: m, nowMs: t0 + backstop.GRACE_MS + 60000 });
  assert.equal(r.alerted, 1, 'young-at-seeding user alerts after grace');
  assert.match(sent[0].text, /young@x\.example/);
  assert.ok(young < seed.cutoffUserId);
  idb.close();

  // Exactly grace old at seeding: above cutoff, alerts 1ms later.
  const idb2 = makeBackstopDb();
  rtUser(idb2, 'old@x.example', RT_OLD());
  rtUser(idb2, 'edge@x.example', new Date(t0 - backstop.GRACE_MS).toISOString());
  const sent2 = [];
  const seed2 = await backstop.runSignupAlertBackstop(
    { db: idb2, env: RT_ENV, mailer: rtMailer(sent2), nowMs: t0 });
  assert.equal(seed2.cutoffUserId, 1, 'exactly-grace user stays above cutoff');
  let r2 = await backstop.runSignupAlertBackstop(
    { db: idb2, env: RT_ENV, mailer: rtMailer(sent2), nowMs: t0 });
  assert.equal(r2.alerted, 0, 'instant path still has its chance at exactly grace');
  r2 = await backstop.runSignupAlertBackstop(
    { db: idb2, env: RT_ENV, mailer: rtMailer(sent2), nowMs: t0 + 1 });
  assert.equal(r2.alerted, 1);
  idb2.close();

  // Grace+1ms old at seeding: inside cutoff, never alerts.
  const idb3 = makeBackstopDb();
  rtUser(idb3, 'old@x.example', RT_OLD());
  rtUser(idb3, 'past@x.example', new Date(t0 - backstop.GRACE_MS - 1).toISOString());
  const sent3 = [];
  const seed3 = await backstop.runSignupAlertBackstop(
    { db: idb3, env: RT_ENV, mailer: rtMailer(sent3), nowMs: t0 });
  assert.equal(seed3.cutoffUserId, 2);
  const r3 = await backstop.runSignupAlertBackstop(
    { db: idb3, env: RT_ENV, mailer: rtMailer(sent3), nowMs: t0 + 3600000 });
  assert.equal(r3.alerted, 0);
  assert.equal(sent3.length, 0);
  idb3.close();
});

test('red team: user created during/just after seeding is caught', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 3);
  const sent = [];
  const m = rtMailer(sent);
  const t0 = Date.now();
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m, nowMs: t0 });
  // Registered while seeding ran in another process: id above cutoff,
  // instant alert stubbed. Owed, delivered once the pipe exists.
  const uid = rtUser(idb, 'during@x.example', new Date(t0).toISOString());
  backstop.recordInstantAlert(idb, uid, { ok: true, stubbed: true });
  const r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: m, nowMs: t0 + 3600000 });
  assert.equal(r.alerted, 1);
  assert.match(sent[0].text, /during@x\.example/);
  idb.close();
});

test('red team: reused user id after deletion alerts, sent/seen not inherited', async () => {
  const idb = makeBackstopDb();
  rtUser(idb, 'a@x.example', RT_OLD());
  const b = rtUser(idb, 'b@x.example', RT_OLD());
  backstop.recordInstantAlert(idb, b, { ok: true, stubbed: false }); // old occupant sent
  const sent = [];
  const m = rtMailer(sent);
  const seed = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(seed.cutoffUserId, b);
  idb.prepare('DELETE FROM users WHERE id = ?').run(b);
  const c = rtUser(idb, 'new@x.example', new Date().toISOString());
  assert.equal(c, b, 'id reused (not AUTOINCREMENT)');
  // New occupant instant alert stubbed: old sent must not suppress it.
  backstop.recordInstantAlert(idb, c, { ok: true, stubbed: true });
  assert.equal(
    idb.prepare('SELECT status FROM signup_alert_state WHERE user_id = ?').get(c).status,
    'stubbed');
  const r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: m, nowMs: Date.now() + 3600000 });
  assert.equal(r.alerted, 1, 'reused-id sign-up alerts despite cutoff + old sent row');
  assert.match(sent[0].text, /new@x\.example/);
  idb.close();
});

test('red team: gate flipped twice, owed stubbed delivers once, sent never repeats', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 2);
  const sent = [];
  const pipe = rtMailer(sent, true);
  await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer([], false) }); // seed, no pipe
  const uid = rtUser(idb, 'owed@x.example', RT_HOUR_AGO());
  backstop.recordInstantAlert(idb, uid, { ok: true, stubbed: true });
  let r = await backstop.runSignupAlertBackstop({ db: idb, env: {}, mailer: pipe });
  assert.equal(r.skipped, true, 'gate off: nothing runs');
  assert.equal(sent.length, 0);
  r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: pipe });
  assert.equal(r.alerted, 1, 'gate back on with pipe: owed alert delivers');
  r = await backstop.runSignupAlertBackstop({ db: idb, env: {}, mailer: pipe });
  assert.equal(r.skipped, true);
  r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: pipe });
  assert.equal(r.alerted, 0, 'second flip does not re-alert or re-seed flood');
  assert.equal(sent.length, 1);
  idb.close();
});

test('red team: old stubbed below cutoff never queues, stubbed above cutoff delivers', async () => {
  const idb = makeBackstopDb();
  const ids = seedOldUsers(idb, 3);
  backstop.recordInstantAlert(idb, ids[2], { ok: true, stubbed: true }); // below cutoff
  const sent = [];
  const stub = rtMailer([], false);
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: stub });
  const above = rtUser(idb, 'above@x.example', RT_HOUR_AGO());
  backstop.recordInstantAlert(idb, above, { ok: true, stubbed: true }); // above cutoff
  let r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: stub });
  assert.equal(r.pending, 1, 'only the above-cutoff stubbed user is queued');
  r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer(sent, true) });
  assert.equal(r.alerted, 1);
  assert.match(sent[0].text, /above@x\.example/);
  assert.equal(sent.length, 1, 'below-cutoff stubbed never alerts');
  idb.close();
});

test('red team: walk tenants never alert whatever the slug case', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 1);
  const sent = [];
  const m = rtMailer(sent);
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  const slugs = ['Walk-Org', 'qa-WALK-x', 'Walkthrough-Org', 'my-walkthrough'];
  slugs.forEach((slug, i) => {
    idb.prepare('INSERT INTO tenants (id, name, slug, plan, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(10 + i, slug, slug, 'starter', RT_OLD());
    rtUser(idb, `walk${i}@x.example`, RT_HOUR_AGO(), 10 + i);
  });
  rtUser(idb, 'real@x.example', RT_HOUR_AGO());
  const r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, 1, 'only the real tenant alerts');
  assert.match(sent[0].text, /real@x\.example/);
  idb.close();
});

test('red team: concurrent backstop passes alert once', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 1);
  const sent = [];
  const slow = {
    isSesConfigured: () => true,
    sendMail: async (msg) => {
      await new Promise((res) => setTimeout(res, 30));
      sent.push(msg);
      return { ok: true, stubbed: false };
    },
  };
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: slow });
  rtUser(idb, 'new@x.example', RT_HOUR_AGO());
  const [r1, r2] = await Promise.all([
    backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: slow }),
    backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: slow }),
  ]);
  assert.equal(sent.length, 1, 'claim + lease: exactly one alert');
  assert.equal(r1.alerted + r2.alerted, 1);
  idb.close();
});

test('red team: mailer throws and ses probe throws never crash or lose the alert', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 1);
  const sent = [];
  await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer(sent) });
  const uid = rtUser(idb, 'new@x.example', RT_HOUR_AGO());
  const throwing = {
    isSesConfigured: () => { throw new Error('cfg boom'); },
    sendMail: async () => { throw new Error('send boom'); },
  };
  const t0 = Date.now();
  let r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: throwing, nowMs: t0 });
  assert.equal(r.stubbed, 1, 'throwing send recorded stubbed/owed, not sent, no crash');
  assert.equal(
    idb.prepare('SELECT status FROM signup_alert_state WHERE user_id = ?').get(uid).status,
    'stubbed');
  r = await backstop.runSignupAlertBackstop(
    { db: idb, env: RT_ENV, mailer: rtMailer(sent, true), nowMs: t0 + 3600000 });
  assert.equal(r.alerted, 1, 'owed alert delivers on a later cycle with a pipe');
  assert.equal(sent.length, 1);
  idb.close();
});

test('red team: missing signup_events degrades alert text, never blocks alerts', async () => {
  const idb = makeBackstopDb();
  idb.exec('DROP TABLE signup_events');
  seedOldUsers(idb, 1);
  const sent = [];
  const m = rtMailer(sent);
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  rtUser(idb, 'one@x.example', RT_HOUR_AGO());
  rtUser(idb, 'two@x.example', RT_HOUR_AGO());
  const r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, 2, 'poison attribution table blocks nobody');
  assert.equal(r.errors, 0);
  idb.close();
});

test('red team: unreadable created_at seeds as old, alerts above cutoff', async () => {
  const idb = makeBackstopDb();
  rtUser(idb, 'old@x.example', RT_OLD());
  rtUser(idb, 'bad@x.example', 'not-a-date');
  const sent = [];
  const m = rtMailer(sent);
  const seed = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(seed.cutoffUserId, 2, 'unreadable date cannot prove youth at seeding');
  let r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, 0);
  rtUser(idb, 'bad2@x.example', 'garbage');
  r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, 1, 'above cutoff, unreadable date is past grace, not NaN-forever');
  assert.match(sent[0].text, /bad2@x\.example/);
  idb.close();
});

test('red team: backlog caps per pass, remainder stays owed', async () => {
  const idb = makeBackstopDb();
  seedOldUsers(idb, 1);
  const sent = [];
  const m = rtMailer(sent);
  await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  for (let i = 0; i < 105; i++) rtUser(idb, `owed${i}@x.example`, RT_HOUR_AGO());
  let r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, backstop.MAX_ALERTS_PER_RUN);
  assert.equal(r.pending, 5);
  r = await backstop.runSignupAlertBackstop({ db: idb, env: RT_ENV, mailer: m });
  assert.equal(r.alerted, 5, 'remainder delivers next cycle');
  assert.equal(sent.length, 105);
  idb.close();
});

function rtAbDb() {
  const idb = new DatabaseSync(':memory:');
  idb.exec(fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8'));
  return idb;
}

test('red team: concurrent AB pulls at threshold alert once', async () => {
  const idb = rtAbDb();
  const sent = [];
  const slow = {
    isSesConfigured: () => true,
    sendMail: async (msg) => {
      await new Promise((res) => setTimeout(res, 30));
      sent.push(msg);
      return { ok: true, stubbed: false };
    },
  };
  for (let i = 0; i < 11; i++) {
    await abPull.pullAbCounts({ db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: slow });
  }
  const [a, b] = await Promise.all([
    abPull.pullAbCounts({ db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: slow }),
    abPull.pullAbCounts({ db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: slow }),
  ]);
  assert.equal(sent.length, 1, 'claim + lease: exactly one threshold alert');
  assert.equal([a, b].filter((r) => r.alert && r.alert.attempted).length, 1);
  idb.close();
});

test('red team: AB mailer throws at threshold, owed, pipe delivers once; ses probe throws safe', async () => {
  const idb = rtAbDb();
  const throwing = {
    isSesConfigured: () => { throw new Error('cfg boom'); },
    sendMail: async () => { throw new Error('send boom'); },
  };
  let r;
  for (let i = 0; i < 12; i++) {
    r = await abPull.pullAbCounts(
      { db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: throwing });
  }
  assert.equal(r.ok, false, 'pull never throws');
  assert.deepEqual(r.alert, { attempted: true, sent: false, stubbed: true });
  assert.equal(abPull.readAbSyncState(idb).alertStatus, 'stubbed');
  const sent = [];
  r = await abPull.pullAbCounts(
    { db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: rtMailer(sent, true) });
  assert.deepEqual(r.alert, { attempted: true, sent: true, stubbed: false });
  for (let i = 0; i < 8; i++) {
    r = await abPull.pullAbCounts(
      { db: idb, env: AB_ENV, fetchFn: failFetch503, mailer: rtMailer(sent, true) });
    assert.equal(r.alert, null, 'sent alert never repeats within the run');
  }
  assert.equal(sent.length, 1);
  idb.close();
});

test('red team: AB recovery mid-alert does not suppress the next failure run', async () => {
  const sent = [];
  const fast = rtMailer(sent, true);
  await resetAbSync(fast);
  for (let i = 0; i < 11; i++) {
    await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: fast });
  }
  let release;
  const slow = {
    isSesConfigured: () => true,
    sendMail: (msg) => new Promise((resolve) => {
      release = () => { sent.push(msg); resolve({ ok: true, stubbed: false }); };
    }),
  };
  const crossing = abPull.pullAbCounts(
    { db, env: AB_ENV, fetchFn: failFetch503, mailer: slow });
  await new Promise((res) => setTimeout(res, 20));
  // Recovery lands while the threshold alert is in flight.
  await resetAbSync(fast);
  release();
  const r12 = await crossing;
  assert.equal(r12.alert.sent, true, 'the crossing alert itself still sent');
  assert.equal(abPull.readAbSyncState(db).consecutiveFailures, 0);
  assert.equal(abPull.readAbSyncState(db).alertStatus, null,
    'delivered owed alert closes the recovered episode');
  for (let i = 0; i < 12; i++) {
    await abPull.pullAbCounts({ db, env: AB_ENV, fetchFn: failFetch503, mailer: fast });
  }
  assert.equal(sent.length, 2, 'next run of 12 alerts again');
  await resetAbSync(fast);
});

test('red team: morning read no table / no row / stale counts / stale failure state', () => {
  const countsDdl = `CREATE TABLE ab_affiliate_counts (
    id INTEGER PRIMARY KEY, approved INTEGER, pending INTEGER, rejected INTEGER,
    excluded INTEGER, raw_total INTEGER, source_generated_at TEXT, received_at TEXT)`;
  const now = new Date();

  // No sync table, no counts row: unknown count, clean sync, no alarm.
  let idb = new DatabaseSync(':memory:');
  idb.exec(countsDdl);
  let s = abAffiliatesSection(idb, now);
  assert.equal(s.available, false);
  assert.equal(s.approved, null);
  assert.equal(s.sync_alert_due, false);
  assert.equal(s.sync_line, null);
  idb.close();

  // Sync table, no row (gate never flipped): clean.
  idb = new DatabaseSync(':memory:');
  idb.exec(countsDdl);
  idb.exec(fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8'));
  const fresh = new Date(now - 600000).toISOString();
  idb.prepare('INSERT INTO ab_affiliate_counts VALUES (1, 7, 2, 0, 0, 9, ?, ?)')
    .run(fresh, fresh);
  s = abAffiliatesSection(idb, now);
  assert.equal(s.stale, false);
  assert.equal(s.sync_line, null);
  idb.close();

  // Stale counts, sync clean: stale named, not dressed as live.
  idb = new DatabaseSync(':memory:');
  idb.exec(countsDdl);
  const staleAt = new Date(now - 2 * 3600000).toISOString();
  idb.prepare('INSERT INTO ab_affiliate_counts VALUES (1, 7, 2, 0, 0, 9, ?, ?)')
    .run(staleAt, staleAt);
  s = abAffiliatesSection(idb, now);
  assert.equal(s.stale, true);
  assert.match(s.line, /stale: the sync has not landed inside 30 minutes/);
  idb.close();

  // Fresh counts landed after the last recorded failure: the failure
  // state is stale (recovered, state write lost), no false alarm.
  idb = new DatabaseSync(':memory:');
  idb.exec(countsDdl);
  idb.exec(fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8'));
  idb.prepare('INSERT INTO ab_affiliate_counts VALUES (1, 7, 2, 0, 0, 9, ?, ?)')
    .run(fresh, fresh);
  const failedAt = new Date(now - 2 * 3600000).toISOString();
  idb.prepare(`INSERT INTO ab_sync_state
    (id, consecutive_failures, last_ok_at, last_failed_at, last_error, alert_status)
    VALUES (1, 15, ?, ?, 'HTTP 503', 'sent')`).run(failedAt, failedAt);
  s = abAffiliatesSection(idb, now);
  assert.equal(s.sync_alert_due, false, 'stale failure state must not false-alarm');
  assert.equal(s.sync_line, null);
  assert.doesNotMatch(s.line, /not live/);
  // A failure recorded after the counts landed alarms again.
  const failedAfter = new Date(now - 60000).toISOString();
  idb.prepare('UPDATE ab_sync_state SET last_failed_at = ? WHERE id = 1').run(failedAfter);
  s = abAffiliatesSection(idb, now);
  assert.equal(s.sync_alert_due, true);
  assert.match(s.sync_line, /15 straight failed pulls/);
  idb.close();
});

test('red team: morning read earlier-draft sync table and corrupt counts surface', () => {
  const countsDdl = `CREATE TABLE ab_affiliate_counts (
    id INTEGER PRIMARY KEY, approved INTEGER, pending INTEGER, rejected INTEGER,
    excluded INTEGER, raw_total INTEGER, source_generated_at TEXT, received_at TEXT)`;
  const now = new Date();
  const fresh = new Date(now - 600000).toISOString();

  // No alert_status/last_failed_at columns: failures still reported.
  let idb = new DatabaseSync(':memory:');
  idb.exec(countsDdl);
  idb.prepare('INSERT INTO ab_affiliate_counts VALUES (1, 7, 2, 0, 0, 9, ?, ?)')
    .run(fresh, fresh);
  idb.exec(`CREATE TABLE ab_sync_state (id INTEGER PRIMARY KEY,
    consecutive_failures INTEGER, last_ok_at TEXT, last_error TEXT, updated_at TEXT)`);
  idb.prepare('INSERT INTO ab_sync_state VALUES (1, 15, ?, ?, ?)')
    .run(fresh, 'HTTP 503', fresh);
  let s = abAffiliatesSection(idb, now);
  assert.equal(s.sync_consecutive_failures, 15, 'missing alert columns must not hide failures');
  assert.equal(s.sync_alert_due, true);
  assert.match(s.sync_line, /15 straight failed pulls/);
  idb.close();

  // Corrupt failure counts: unknown + alarm, never clean zero/nonsense.
  for (const bad of [-3, 'abc']) {
    idb = new DatabaseSync(':memory:');
    idb.exec(countsDdl);
    idb.prepare('INSERT INTO ab_affiliate_counts VALUES (1, 7, 2, 0, 0, 9, ?, ?)')
      .run(fresh, fresh);
    idb.exec(`CREATE TABLE ab_sync_state (id INTEGER PRIMARY KEY,
      consecutive_failures, last_ok_at TEXT, last_failed_at TEXT,
      last_error TEXT, alert_status TEXT)`);
    idb.prepare('INSERT INTO ab_sync_state VALUES (1, ?, ?, ?, ?, ?)')
      .run(bad, fresh, fresh, 'e', null);
    s = abAffiliatesSection(idb, now);
    assert.equal(s.sync_consecutive_failures, null);
    assert.equal(s.sync_alert_due, true);
    assert.match(s.sync_line, /unreadable/);
    idb.close();
  }
});

test('red team: counts table missing still names failing sync in morning read', () => {
  const idb = new DatabaseSync(':memory:');
  idb.exec(fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8'));
  idb.prepare(`INSERT INTO ab_sync_state
    (id, consecutive_failures, last_failed_at, last_error)
    VALUES (1, 15, ?, 'HTTP 503')`).run(new Date().toISOString());
  assert.throws(() => abAffiliatesSection(idb, new Date()), (e) => {
    assert.match(e.message, /ab_affiliate_counts table missing/);
    assert.equal(e.sync.sync_alert_due, true);
    assert.match(e.sync.sync_line, /15 straight failed pulls/);
    return true;
  });
  idb.close();

  // Compile merge: the sync line reaches feed_down_lines.
  const payload = compileMorningRead(db, {
    tenantId: 1,
    feeds: {
      abAffiliates: () => {
        const e = new Error('ab_affiliate_counts table missing (migration 041 not applied?)');
        e.sync = {
          sync_consecutive_failures: 15, sync_alert_due: true,
          sync_line: 'Armor Bearer sync is failing: 15 straight failed pulls.',
        };
        throw e;
      },
    },
  });
  assert.ok(payload.feed_down_lines.some(
    (l) => /sync is failing: 15 straight/.test(l)),
  'feed-down lines name the failing sync, not only the generic section failure');
});

test('red team: migration 049 is idempotent and its constraints hold', () => {
  const idb = new DatabaseSync(':memory:');
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '049_server_side_timers.sql'), 'utf8');
  idb.exec(sql);
  idb.exec(sql); // second apply: no error, no duplicate tables
  const tables = idb.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map((r) => r.name);
  assert.deepEqual(tables,
    ['ab_sync_state', 'signup_alert_backstop_state', 'signup_alert_state']);
  assert.throws(() => idb.prepare(
    'INSERT INTO signup_alert_backstop_state VALUES (2, ?, 0)').run(RT_OLD()));
  assert.throws(() => idb.prepare(
    'INSERT INTO signup_alert_backstop_state VALUES (1, ?, -1)').run(RT_OLD()));
  assert.throws(() => idb.prepare(
    "INSERT INTO signup_alert_state (user_id, status, source) VALUES (1, 'bogus', 'seed')").run());
  assert.throws(() => idb.prepare(
    "INSERT INTO ab_sync_state (id, alert_status) VALUES (1, 'bogus')").run());
  idb.close();
});

// Removed in patch-only Step 2: Claude v3 env blank-override test, not Step 2.
