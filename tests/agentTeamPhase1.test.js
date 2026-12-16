'use strict';
/**
 * Agent Team Phase 1 (Michael's order, 2026-12-15): Morning Numbers,
 * Health, Signup Watcher lookers summary, Project Manager morning compile.
 *
 * Proof points: counts match the seeded source rows, machine traffic is
 * out of the looker numbers, house walk tenants are out of the signup
 * numbers, a broken feed reads feed down (never placeholder zeros) and
 * never kills the compile, recompile is idempotent per day, non-house
 * tenants get 403, decisions add and close, silent agents are named,
 * the worker overlap guard holds, and the outside watcher exits nonzero
 * on silence and zero when all four agents report clean.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('path');
const { setupTestEnv, startServer, client } = require('./helpers');

const PW = 'pass' + 'word-1234';
const HUMAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

setupTestEnv();

let server, base, db, house, other, agentsLib;

function hoursAgoIso(h) {
  return new Date(Date.now() - h * 3600 * 1000).toISOString();
}

function seedTenant(slug, name, createdHoursAgo, sessionId) {
  const at = hoursAgoIso(createdHoursAgo);
  const t = db.prepare(
    'INSERT INTO tenants (name, slug, plan, created_at) VALUES (?, ?, ?, ?)'
  ).run(name, slug, 'starter', at);
  const u = db.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(t.lastInsertRowid, `owner@${slug}.example`, 'x', `${name} Owner`, at);
  db.prepare(
    'INSERT INTO signup_events (tenant_id, user_id, session_id, landing_path, referrer, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(t.lastInsertRowid, u.lastInsertRowid, sessionId, '/', 'https://google.example/', at);
  return t.lastInsertRowid;
}

function seedVisit(sessionId, visitPath, referrer, ua, hoursAgo) {
  db.prepare(
    'INSERT INTO site_visits (tenant_id, path, referrer, user_agent, ip_hash, session_id, created_at) VALUES (NULL, ?, ?, ?, ?, ?, ?)'
  ).run(visitPath, referrer, ua, `hash-${sessionId}`, sessionId, hoursAgoIso(hoursAgo));
}

before(async () => {
  ({ server, base } = await startServer());
  ({ db } = require('../src/db'));
  agentsLib = require('../src/lib/agents/phase1');

  // The house tenant (id 1, D2RM) is created by the app's own boot
  // seeding in a fresh database; add an owner user to it and log in,
  // same pattern as tests/schoolAthletics.test.js.
  const { unscoped } = require('../src/db');
  const password = require('../src/lib/password');
  const houseTenant = unscoped.getTenantById(1);
  assert.ok(houseTenant, 'house tenant (id 1) exists after boot');
  unscoped.createUser(1, 'house@agents.example', await password.hash(PW), 'House Owner', 'owner');
  house = client(base);
  const login = await house.post('/api/auth/login', {
    email: 'house@agents.example', password: PW,
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));

  // A normal second tenant (its signup event counts in the numbers).
  other = client(base);
  const reg2 = await other.post('/api/auth/register', {
    companyName: 'Other Org', email: 'other@agents.example',
    password: PW, plan: 'starter',
  });
  assert.equal(reg2.status, 201, JSON.stringify(reg2.json));

  // Seeded signups: one real in 24h, one real in 7d, one house walk test
  // tenant (excluded by the signup-alert slug rule), one outside 7d.
  seedTenant('real-church-a', 'Real Church A', 2, 'sess-signed');
  seedTenant('real-church-b', 'Real Church B', 72, 'sess-b');
  seedTenant('scribe-walk-test', 'Scribe Walk Test', 1, 'sess-walk');
  seedTenant('old-church', 'Old Church', 240, 'sess-old-signup');

  // Seeded visits: 3 human lookers in 7d (one of them signed up), plus
  // machine rows that must not count, plus one human outside the window.
  seedVisit('sess-signed', '/', 'https://google.example/', HUMAN_UA, 5);
  seedVisit('sess-signed', '/pricing', '', HUMAN_UA, 5);
  seedVisit('sess-look1', '/', 'https://example.org/post', HUMAN_UA, 2);
  seedVisit('sess-look1', '/signup', '', HUMAN_UA, 2);
  seedVisit('sess-look2', '/pricing', '', HUMAN_UA, 72);
  seedVisit('sess-bot', '/', '', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 1);
  seedVisit('sess-curl', '/', '', 'curl/8.5.0', 1);
  seedVisit('sess-pr', '/t/abc123', '', HUMAN_UA, 1);
  seedVisit('sess-old', '/', '', HUMAN_UA, 240);

  // Warm leads, Armor Bearer counts, email snapshot for the house tenant.
  db.prepare("INSERT INTO warm_lead_segments (tenant_id, segment_key, label, tracked) VALUES (1, 'pr', 'PR', 100)").run();
  db.prepare("INSERT INTO warm_lead_segments (tenant_id, segment_key, label, tracked) VALUES (1, 'manna', 'MannaAi', 50)").run();
  const wl = db.prepare(
    'INSERT INTO warm_leads (tenant_id, segment_key, email, name, opens, clicks, last_activity) VALUES (1, ?, ?, ?, ?, ?, ?)');
  wl.run('pr', 'a@warm.example', 'A', 3, 2, hoursAgoIso(3));
  wl.run('pr', 'b@warm.example', 'B', 1, 0, hoursAgoIso(4));
  wl.run('manna', 'a@warm.example', 'A', 2, 1, hoursAgoIso(2));
  db.prepare(
    'INSERT INTO warm_lead_sync_state (tenant_id, computed_at) VALUES (1, ?)'
  ).run(hoursAgoIso(1));

  db.prepare(`
    INSERT INTO ab_affiliate_counts
      (id, approved, pending, rejected, excluded, raw_total, audit_json, source_generated_at, received_at)
    VALUES (1, 7, 2, 1, 3, 13, '[]', ?, ?)`).run(hoursAgoIso(0.1), hoursAgoIso(0.1));

  // Upsert: the boot demo seed may already have planted zeroed starter
  // rows for the house tenant (insert-only on its side, so ours stand).
  const snap = db.prepare(`
    INSERT INTO email_snapshots (tenant_id, window_key, sent, opens, clicks, unsubs, bounces, replies, captured_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, window_key) DO UPDATE SET
      sent = excluded.sent, opens = excluded.opens, clicks = excluded.clicks,
      unsubs = excluded.unsubs, bounces = excluded.bounces,
      replies = excluded.replies, captured_at = excluded.captured_at`);
  snap.run('24h', 10, 4, 1, 0, 0, 2, hoursAgoIso(0.5));
  snap.run('7d', 70, 30, 9, 1, 2, 5, hoursAgoIso(0.5));
});
after(async () => { server.close(); });

test('migration 043 tables exist and version is at least 43', () => {
  const v = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v;
  assert.ok(v >= 43, `migration version ${v}`);
  for (const t of ['agent_runs', 'morning_reads', 'agent_decisions']) {
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    assert.ok(row, `${t} exists`);
  }
});

test('compile: counts match source, bots and walk tenants excluded', async () => {
  const r = await house.post('/api/agents/compile', {});
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 400));
  const nm = r.json.night_movement;

  // Signups: real-church-a (2h) + Other Org (now) in 24h; + real-church-b
  // (3d) in 7d. Walk tenant excluded, old church outside the window,
  // house tenant never counts as its own signup.
  assert.equal(nm.signups.signups_24h, 2);
  assert.equal(nm.signups.signups_7d, 3);
  assert.equal(nm.signups.new_tenants_24h, 2);
  assert.equal(nm.signups.new_tenants_7d, 3);
  assert.equal(nm.signups.test_signups_excluded_7d, 1);
  assert.ok(nm.signups.recent.some(s => s.slug === 'real-church-a'));
  assert.ok(!nm.signups.recent.some(s => s.slug === 'scribe-walk-test'));

  // Cross-check against a direct source query.
  const src = db.prepare(`
    SELECT COUNT(*) AS n FROM signup_events s JOIN tenants t ON t.id = s.tenant_id
    WHERE s.created_at >= ? AND s.tenant_id != 1
      AND t.slug NOT LIKE '%-walk-%' AND t.slug NOT LIKE 'walk-%'
  `).get(hoursAgoIso(24 * 7)).n;
  assert.equal(nm.signups.signups_7d, src);

  // Lookers: human only. Bot, curl and PR-tracker rows are machine rows.
  assert.equal(nm.lookers.pageviews_7d, 5);
  assert.equal(nm.lookers.pageviews_24h, 4);
  assert.equal(nm.lookers.lookers_7d, 3);
  assert.equal(nm.lookers.lookers_24h, 2);
  assert.equal(nm.lookers.lookers_not_signed_up_7d, 2);
  assert.equal(nm.lookers.lookers_not_signed_up_24h, 1);
  assert.equal(nm.lookers.machine_rows_excluded_7d, 3);
  const topPaths = Object.fromEntries(nm.lookers.top_paths_7d.map(p => [p.value, p.views]));
  assert.equal(topPaths['/'], 2);
  assert.equal(topPaths['/pricing'], 2);
  assert.ok(nm.lookers.top_referrers_7d.some(x => x.value === 'https://google.example/'));

  // Warm leads: distinct people across segments, segmented by line.
  assert.equal(nm.warm_leads.count, 2);
  assert.equal(nm.warm_leads.clickers, 1);
  const seg = Object.fromEntries(nm.warm_leads.by_segment.map(s => [s.segment_key, s.warm]));
  assert.deepEqual(seg, { manna: 1, pr: 2 });

  // Armor Bearer affiliates + email snapshot, fresh and stamped.
  assert.equal(nm.ab_affiliates.approved, 7);
  assert.equal(nm.ab_affiliates.pending, 2);
  assert.equal(nm.ab_affiliates.stale, false);
  assert.equal(nm.email.windows['24h'].sent, 10);
  assert.equal(nm.email.windows['24h'].replies, 2);

  // Health inside the compile: all four agents reporting, version >= 43.
  assert.equal(r.json.health.db_ok, true);
  assert.ok(r.json.health.migration_version >= 43);
  assert.deepEqual(r.json.health.silent_agents, []);
  assert.equal(r.json.health.backup.known, false, 'no backup beside the test DB reads unknown, not a fake age');
  const warmTab = r.json.health.completeness.find(c => c.table === 'warm_leads');
  assert.equal(warmTab.count, 3);
  assert.deepEqual(r.json.feed_down_lines, []);
  assert.ok(r.json.lines.some(l => l.startsWith('Signups: 2 in 24 hours')));

  // Every agent run recorded, all ok.
  const runs = db.prepare(
    'SELECT agent, status FROM agent_runs ORDER BY id').all();
  assert.equal(runs.length, 4);
  assert.deepEqual(runs.map(x => x.agent),
    ['morning_numbers', 'lookers', 'health', 'project_manager']);
  assert.ok(runs.every(x => x.status === 'ok'));
});

test('recompile is idempotent per day and morning-read serves it', async () => {
  const r = await house.post('/api/agents/compile', {});
  assert.equal(r.status, 200);
  const rows = db.prepare(
    'SELECT COUNT(*) AS n FROM morning_reads WHERE tenant_id = 1').get().n;
  assert.equal(rows, 1, 'same tenant + day upserts one row');

  const read = await house.get('/api/agents/morning-read');
  assert.equal(read.status, 200);
  assert.equal(read.json.read_date, new Date().toISOString().slice(0, 10));
  assert.equal(read.json.night_movement.signups.signups_7d, 3);
});

test('non-house tenant gets 403 on every agent route', async () => {
  for (const [method, p, body] of [
    ['get', '/api/agents/morning-read'],
    ['get', '/api/agents/health-lines'],
    ['post', '/api/agents/compile', {}],
    ['get', '/api/agents/decisions'],
    ['post', '/api/agents/decisions', { title: 'nope' }],
    ['patch', '/api/agents/decisions/1', { status: 'done' }],
  ]) {
    const r = await other[method](p, body);
    assert.equal(r.status, 403, `${method} ${p}`);
    assert.equal(r.json.error, 'house_only');
  }
  const anon = client(base);
  const r = await anon.get('/api/agents/morning-read');
  assert.equal(r.status, 401);
});

test('decisions add, show in the read, and close', async () => {
  const bad = await house.post('/api/agents/decisions', { title: '  ' });
  assert.equal(bad.status, 400);

  const add = await house.post('/api/agents/decisions', {
    title: 'Pick the morning read delivery', detail: 'Manna only or Manna plus chat',
  });
  assert.equal(add.status, 201, JSON.stringify(add.json));
  const id = add.json.decision.id;
  assert.equal(add.json.decision.status, 'open');

  const compiled = await house.post('/api/agents/compile', {});
  assert.equal(compiled.json.decisions_open.length, 1);
  assert.equal(compiled.json.decisions_open[0].title, 'Pick the morning read delivery');
  assert.ok(compiled.json.lines.some(l => l.includes('Decisions waiting on you: 1')));

  const badStatus = await house.patch(`/api/agents/decisions/${id}`, { status: 'maybe' });
  assert.equal(badStatus.status, 400);

  const done = await house.patch(`/api/agents/decisions/${id}`, { status: 'done' });
  assert.equal(done.status, 200);
  assert.equal(done.json.decision.status, 'done');
  assert.ok(done.json.decision.done_at);

  const after2 = await house.post('/api/agents/compile', {});
  assert.deepEqual(after2.json.decisions_open, []);
});

test('feed down: injected failure yields feed_down with last true values, never zeros', () => {
  // Yesterday's read holds the last true signup numbers.
  const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const prevPayload = {
    night_movement: { signups: { signups_24h: 9, signups_7d: 21, line: 'old line' } },
  };
  db.prepare(
    'INSERT INTO morning_reads (tenant_id, read_date, payload_json, compiled_at) VALUES (1, ?, ?, ?)'
  ).run(yesterday, JSON.stringify(prevPayload), hoursAgoIso(24));

  const payload = agentsLib.compileMorningRead(db, {
    tenantId: 1,
    feeds: { signups: () => { throw new Error('signup feed exploded'); } },
  });
  const s = payload.night_movement.signups;
  assert.equal(s.feed_down, true);
  assert.match(s.error, /signup feed exploded/);
  assert.equal(s.signups_24h, undefined, 'no placeholder zero dressed as a number');
  assert.equal(s.last_true.signups_24h, 9);
  assert.ok(s.last_true_at);
  assert.ok(payload.feed_down_lines.some(l => l.startsWith('Feed down: signups')));
  // The rest of the compile still landed.
  assert.equal(payload.night_movement.lookers.lookers_7d, 3);
  const run = db.prepare(
    "SELECT status FROM agent_runs WHERE agent = 'morning_numbers' ORDER BY id DESC LIMIT 1").get();
  assert.equal(run.status, 'feed_down');

  db.prepare('DELETE FROM morning_reads WHERE read_date = ?').run(yesterday);
});

test('feed down: a renamed source table degrades one section, compile survives', async () => {
  db.exec('ALTER TABLE warm_leads RENAME TO warm_leads_bak');
  try {
    const r = await house.post('/api/agents/compile', {});
    assert.equal(r.status, 200, 'compile survives a broken feed');
    assert.equal(r.json.night_movement.warm_leads.feed_down, true);
    assert.equal(r.json.night_movement.warm_leads.count, undefined);
    assert.equal(r.json.night_movement.signups.signups_7d, 3, 'other sections still true');
    assert.ok(r.json.feed_down_lines.some(l => l.startsWith('Feed down: warm leads')));
    const missing = r.json.health.completeness.find(c => c.table === 'warm_leads');
    assert.equal(missing.missing_table, true);
  } finally {
    db.exec('ALTER TABLE warm_leads_bak RENAME TO warm_leads');
  }
  const clean = await house.post('/api/agents/compile', {});
  assert.equal(clean.json.night_movement.warm_leads.count, 2);
  assert.deepEqual(clean.json.feed_down_lines, []);
});

test('health names silent agents past the threshold', async () => {
  const r = await house.get('/api/agents/health-lines');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.health.silent_agents, []);

  const future = new Date(Date.now() + 2 * 3600 * 1000);
  const health = agentsLib.healthSection(db, { now: future, tenantId: 1 });
  assert.deepEqual(health.silent_agents.sort(),
    ['health', 'lookers', 'morning_numbers', 'project_manager']);
  assert.ok(health.lines.some(l => l.includes('Silent agents:')));
});

test('worker: env gate off by default, overlap guard skips a second cycle', async () => {
  const { startAgentTeamWorker, agentTeamEnabled } = require('../src/workers/agentTeamWorker');
  assert.equal(agentTeamEnabled({}), false);
  assert.equal(agentTeamEnabled({ MANNA_AGENT_TEAM: '1' }), true);
  assert.equal(startAgentTeamWorker({ env: {} }), null, 'no worker without the env go');

  let calls = 0;
  const worker = startAgentTeamWorker({
    force: true,
    firstDelayMs: 60000,
    intervalMs: 60000,
    log: { log() {}, error() {} },
    compileFn: async () => {
      calls += 1;
      await new Promise(res => setTimeout(res, 60));
      return { read_date: 'test', feed_down_lines: [] };
    },
  });
  try {
    const first = worker.cycle();
    const second = await worker.cycle();
    assert.deepEqual(second, { skipped: true, reason: 'overlap' });
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    assert.equal(calls, 1, 'the overlapping tick never ran a second compile');
  } finally {
    worker.stop();
  }
});

function runWatcher(env) {
  return new Promise(resolve => {
    execFile(process.execPath,
      [path.join(__dirname, '..', 'scripts', 'agent-health-watch.js')],
      {
        env: {
          ...process.env,
          DATABASE_PATH: process.env.DATABASE_PATH,
          MANNA_HEALTH_URL: `${base}/health`,
          ...env,
        },
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout, stderr });
      });
  });
}

test('outside watcher: exit 0 when clean, nonzero when an agent goes silent', async () => {
  const cleanCompile = await house.post('/api/agents/compile', {});
  assert.deepEqual(cleanCompile.json.feed_down_lines, []);

  const ok = await runWatcher({});
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Agent watch OK/);

  // Age the lookers agent past the silence limit: the watcher must alarm.
  db.prepare(
    "UPDATE agent_runs SET finished_at = ? WHERE agent = 'lookers'"
  ).run(hoursAgoIso(3));
  const alarm = await runWatcher({});
  assert.equal(alarm.code, 1, alarm.stdout + alarm.stderr);
  assert.match(alarm.stdout, /AGENT WATCH ALARM: Agent lookers is silent/);

  // Restore a clean state for anything that runs after this file.
  await house.post('/api/agents/compile', {});
});

test('red team: viewer locked out, strict ids, machine UAs, stale email, corrupt read self-repairs', async () => {
  // A viewer inside the house tenant neither reads signup emails nor
  // closes Michael's decisions.
  const { unscoped } = require('../src/db');
  const password = require('../src/lib/password');
  unscoped.createUser(1, 'viewer@agents.example', await password.hash(PW), 'Viewer', 'viewer');
  const viewer = client(base);
  await viewer.post('/api/auth/login', { email: 'viewer@agents.example', password: PW });
  assert.equal((await viewer.get('/api/agents/morning-read')).status, 403);
  assert.equal((await viewer.post('/api/agents/decisions', { title: 'nope' })).status, 403);

  // parseInt traps: '1abc' must not close decision 1.
  for (const id of ['1abc', '1.9', '1 OR 1=1']) {
    const r = await house.patch(`/api/agents/decisions/${encodeURIComponent(id)}`, { status: 'done' });
    assert.equal(r.status, 400, id);
  }
  const objTitle = await house.post('/api/agents/decisions', { title: { evil: 1 } });
  assert.equal(objTitle.status, 400);

  // Machine clients and empty UA are not lookers; slug rule is case-blind.
  for (const ua of ['', null, 'python-urllib/3.11', 'axios/1.6.0', 'node-fetch/3',
    'PostmanRuntime/7.32', 'okhttp/4.12', 'libwww-perl/6.72']) {
    assert.equal(agentsLib.isHumanVisit(ua, '/pricing'), false, String(ua));
  }
  assert.equal(agentsLib.isHumanVisit(HUMAN_UA, '/pricing'), true);
  assert.equal(agentsLib.isTestTenantSlug('QA-WALK-2'), true);

  // Zeroed starter email rows read unknown; an old snapshot reads stale.
  db.prepare('UPDATE email_snapshots SET sent = 0, opens = 0, clicks = 0, unsubs = 0, bounces = 0, replies = 0 WHERE tenant_id = 1').run();
  let payload = agentsLib.compileMorningRead(db, { tenantId: 1 });
  assert.equal(payload.night_movement.email.available, false);
  assert.match(payload.night_movement.email.line, /unknown \(not zero\)/);
  db.prepare("UPDATE email_snapshots SET sent = 999, captured_at = ? WHERE tenant_id = 1 AND window_key = '24h'")
    .run(hoursAgoIso(240));
  payload = agentsLib.compileMorningRead(db, { tenantId: 1 });
  assert.equal(payload.night_movement.email.stale, true);
  assert.ok(payload.feed_down_lines.some(l => /Stale: no email snapshot/.test(l)));

  // Garbage run time is silence in health, never health.
  db.prepare("UPDATE agent_runs SET finished_at = 'not-a-date' WHERE agent = 'lookers'").run();
  const health = agentsLib.healthSection(db, { now: new Date(), tenantId: 1 });
  assert.ok(health.silent_agents.includes('lookers'));
  await house.post('/api/agents/compile', {});

  // A corrupt stored read recompiles instead of 500ing forever.
  const today = new Date().toISOString().slice(0, 10);
  db.prepare("UPDATE morning_reads SET payload_json = '{broken' WHERE tenant_id = 1 AND read_date = ?").run(today);
  const read = await house.get('/api/agents/morning-read');
  assert.equal(read.status, 200);
  assert.equal(read.json.read_date, today);
});
