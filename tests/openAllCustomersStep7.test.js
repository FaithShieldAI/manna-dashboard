'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const express = require('express'); const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-open-')), 'test.db');
delete process.env.MANNA_AUTOMATION; delete process.env.MANNA_AUTO_COLLECT;
delete process.env.MANNA_AUTO_ENRICH; delete process.env.MANNA_AUTO_SOCIAL;
function db() {
  const d = new DatabaseSync(':memory:');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql',
    '058_social_drafts_step5.sql', '059_approval_list_step6.sql',
    '060_open_all_customers_step7.sql', '061_social_metering.sql']) {
    d.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  d.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, plan TEXT)");
  // 2 = Emily-shaped Heavy 30 first customer (test fixture only),
  // 3 = Heavy 10, 4 = Starter, 5 = pro (Heavy 10 limits, Michael
  // Dec 22, 2026), 6 = Heavy 30 not opted in, 7 = influencer,
  // 8 = agency, 9 = unknown plan (off)
  d.exec("INSERT INTO tenants VALUES(1,'starter'),(2,'heavy30'),(3,'heavy10'),(4,'starter'),(5,'pro'),(6,'heavy30'),(7,'influencer'),(8,'agency'),(9,'mystery')");
  d.exec("CREATE TABLE email_dead_list(email TEXT)");
  d.exec("CREATE TABLE influencers(id INTEGER PRIMARY KEY, tenant_id INTEGER, email TEXT)");
  d.exec(`CREATE TABLE scribe_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL, draft_type TEXT NOT NULL, title TEXT NOT NULL,
    body TEXT, payload_json TEXT, status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  d.exec(`CREATE TABLE video_jobs(id INTEGER PRIMARY KEY, tenant_id INTEGER,
    script TEXT, duration_s REAL, status TEXT, created_at TEXT)`);
  d.exec(`CREATE TABLE video_minute_packs(id INTEGER PRIMARY KEY, tenant_id INTEGER,
    month_key TEXT, minutes INTEGER)`);
  return d;
}
const ALL_ON = { MANNA_AUTOMATION: '1', MANNA_AUTO_COLLECT: '1',
  MANNA_AUTO_ENRICH: '1', MANNA_AUTO_SOCIAL: '1' };
const MON = new Date('2026-12-21T20:00:00Z'); // Monday noon Pacific
function ready(d, t, cap) {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3');
  const E = require('../src/lib/agents/enrichmentStep4');
  const D = require('../src/lib/agents/socialDraftsStep5');
  const T = require('../src/lib/agents/tenantAgentsStep7');
  const L = require('../src/lib/agents/approvalListStep6');
  T.setEnabled(d, t, true, 'owner');
  const p = S.propose(d, t, 'collect faith-based influencers, public email, youtube');
  S.confirm(d, t, p.instruction.id, true);
  S.savePreferences(d, t, { platforms: 'instagram', tone: 'plain',
    frequency: '6/day', time_of_day: '9am' });
  D.saveProgram(d, t, 'faithshield_ai');
  C.updateSettings(d, t, { ai_spend_cap_cents: cap == null ? 500 : cap, daily_ceiling: 5000 });
  C.firstRunOk(d, t, 'owner'); E.firstRunOk(d, t, 'owner'); D.firstRunOk(d, t, 'owner');
  return { S, C, E, D, T, L, jobId: p.instruction.id };
}

test('plan limits: starter collect 100 social off, heavy 250, heavy10 social 3 heavy30 6, house heavy30', async () => {
  const d = db(); const T = require('../src/lib/agents/tenantAgentsStep7');
  assert.deepEqual(T.limits('starter'), { agents: true, collect_per_day: 100, social_per_day: 0, video_minutes: 0 });
  assert.equal(T.limits('heavy10').collect_per_day, 250);
  assert.equal(T.limits('heavy10').social_per_day, 3);
  assert.equal(T.limits('heavy30').social_per_day, 6);
  assert.equal(T.limits('unknown').agents, false);
  assert.equal(T.limits('mystery').agents, false);
  // house: Heavy 30 limits (Michael confirmed Dec 22, 2026)
  assert.deepEqual(T.limits('house'),
    { agents: true, collect_per_day: 250, social_per_day: 6, video_minutes: null });
  assert.equal(T.status(d, 1).limits.social_per_day, 6);
  assert.equal(T.status(d, 1).minute_pool.base_minutes, 30);
  // starter collection ceiling is min(own setting 5000, plan 100)
  const s4 = ready(d, 4);
  const g = s4.C.gate(d, 4, ALL_ON, MON);
  assert.equal(g.ok, true); assert.equal(g.settings.daily_ceiling, 100);
  const emails = Array.from({ length: 150 }, (_, i) => 'p' + i + '@church' + i + '.org');
  const r = await s4.C.runDaily(d, 4, { env: ALL_ON, now: MON,
    sourceFn: async (job, limit) => ({ emails: emails.slice(0, limit),
      usage: { tokens_in: 0, tokens_out: 0, ai_model: 'none-no-ai', ai_cost_cents: 0, metered: true } }) });
  assert.equal(r.found, 25); // per-job batch still applies under the ceiling
  // starter social off even opted in with cap + first-run OK
  const soc = await s4.D.runSocial(d, 4, { env: ALL_ON, now: MON,
    draftFn: async () => ({ text: 'FaithShield AI $8.99/mo', usage: null }) });
  assert.equal(soc.reason, 'tier_off');
  // starter enrichment allowed (Michael confirmed Dec 22, 2026):
  // opted in with cap + first-run OK, the enrich gate passes plan
  assert.equal(s4.E.gate(d, 4, ALL_ON, MON).ok, true);
});

// Michael Dec 22, 2026: pro, influencer, agency = Heavy 10 limits,
// agents on with opt-in, own cap and first-run OKs unchanged.
for (const [tid, plan] of [[5, 'pro'], [7, 'influencer'], [8, 'agency']]) {
  test(plan + ' plan: Heavy 10 limits, agents on with opt-in', async () => {
    const d = db(); const T = require('../src/lib/agents/tenantAgentsStep7');
    const D = require('../src/lib/agents/socialDraftsStep5');
    assert.deepEqual(T.limits(plan), T.limits('heavy10'));
    assert.deepEqual(T.limits(plan),
      { agents: true, collect_per_day: 250, social_per_day: 3, video_minutes: 10 });
    assert.equal(D.tierLimit(plan), 3);
    // opt-in defaults OFF: lanes refuse until the customer turns on
    const s = ready(d, tid); T.setEnabled(d, tid, false, 'owner');
    assert.equal(T.status(d, tid).agents_enabled, false);
    assert.equal(s.C.gate(d, tid, ALL_ON, MON).reason, 'agents_not_enabled');
    assert.equal(s.E.gate(d, tid, ALL_ON, MON).reason, 'agents_not_enabled');
    // opted in (ready() set cap + first-run OKs): every lane passes,
    // collection ceiling is Heavy 250, minute pool base is 10
    T.setEnabled(d, tid, true, 'owner');
    const g = s.C.gate(d, tid, ALL_ON, MON);
    assert.equal(g.ok, true); assert.equal(g.settings.daily_ceiling, 250);
    assert.equal(s.E.gate(d, tid, ALL_ON, MON).ok, true);
    const st = T.status(d, tid);
    assert.equal(st.plan, plan);
    assert.equal(st.minute_pool.base_minutes, 10);
    const soc = await s.D.runSocial(d, tid, { env: ALL_ON, now: MON,
      draftFn: async () => ({ text: 'FaithShield AI $8.99/mo', usage: null }) });
    assert.equal(soc.ran, true); assert.equal(soc.drafted, 3); // Heavy 10 cap, prefs asked 6/day
    // kill switches OFF still stop the lane cold
    assert.equal(s.C.gate(d, tid, {}, MON).reason, 'kill_switch_off');
  });
}

test('unknown plan stays off on every lane', async () => {
  const d = db(); const T = require('../src/lib/agents/tenantAgentsStep7');
  const s9 = ready(d, 9);
  assert.equal(T.limits('mystery').agents, false);
  assert.equal(s9.C.gate(d, 9, ALL_ON, MON).reason, 'tier_off');
  assert.equal(s9.E.gate(d, 9, ALL_ON, MON).reason, 'tier_off');
  const soc = await s9.D.runSocial(d, 9, { env: ALL_ON, now: MON,
    draftFn: async () => ({ text: 'x', usage: null }) });
  assert.equal(soc.reason, 'tier_off');
});

test('per-customer opt-in, cap, and first-run OKs: house OK satisfies nobody else', async () => {
  const d = db();
  const T = require('../src/lib/agents/tenantAgentsStep7');
  const C = require('../src/lib/agents/collectorStep3');
  // tenant 6 Heavy 30, never opted in: all lanes refuse
  const s6 = ready(d, 6); T.setEnabled(d, 6, false, 'owner');
  assert.equal(C.gate(d, 6, ALL_ON, MON).reason, 'agents_not_enabled');
  assert.equal(s6.E.gate(d, 6, ALL_ON, MON).reason, 'agents_not_enabled');
  assert.equal((await s6.D.runSocial(d, 6, { env: ALL_ON, now: MON,
    draftFn: async () => ({ text: 'x', usage: null }) })).reason, 'agents_not_enabled');
  assert.deepEqual(T.enabledTenants(d), [1]);
  // house first-run OKs + cap do not leak to a customer
  ready(d, 1);
  const s2 = ready(d, 2);
  d.prepare('UPDATE automation_settings SET first_run_ok_at=NULL, enrich_first_run_ok_at=NULL, social_first_run_ok_at=NULL, ai_spend_cap_cents=NULL WHERE tenant_id=2').run();
  assert.equal(C.gate(d, 2, ALL_ON, MON).reason, 'spend_cap_not_set');
  s2.C.updateSettings(d, 2, { ai_spend_cap_cents: 500 });
  assert.equal(C.gate(d, 2, ALL_ON, MON).reason, 'first_run_waiting_michael_ok');
  s2.C.firstRunOk(d, 2, 'owner');
  assert.equal(s2.E.gate(d, 2, ALL_ON, MON).reason, 'first_run_waiting_michael_ok');
  assert.equal((await s2.D.runSocial(d, 2, { env: ALL_ON, now: MON,
    draftFn: async () => ({ text: 'x', usage: null }) })).reason, 'first_run_waiting_ok');
  // switches OFF still stop an opted-in Heavy customer cold
  s2.E.firstRunOk(d, 2, 'owner'); s2.D.firstRunOk(d, 2, 'owner');
  assert.equal(C.gate(d, 2, {}, MON).reason, 'kill_switch_off');
});

test('hard isolation: no customer sees another contacts, drafts, settings, jobs, approvals', async () => {
  const d = db();
  const a = ready(d, 2); const b = ready(d, 3);
  // A collects + drafts + queues an email
  await a.C.runDaily(d, 2, { env: ALL_ON, now: MON,
    sourceFn: async () => ({ emails: ['alpha@a-church.org'],
      usage: { tokens_in: 0, tokens_out: 0, ai_model: 'none-no-ai', ai_cost_cents: 0, metered: true } }) });
  await a.D.runSocial(d, 2, { env: ALL_ON, now: MON,
    draftFn: async () => ({ text: 'FaithShield AI is $8.99/mo. A draft.', usage: null }) });
  const em = a.L.queueEmail(d, 2, { subject: 'A subject', body: 'A body',
    recipients: ['alice@a-church.org', 'bob@b-church.org', 'carol@c-church.org'] });
  // Step 6 v2 masking per tenant: A owner sees masked sample only;
  // B owner as viewer on A's list gets no sample at all
  const aEmail = a.L.list(d, 2, MON, { viewer: { role: 'owner', tenant_id: 2 } })
    .items.find(i => i.kind === 'email');
  assert.deepEqual(aEmail.recipient_sample_masked,
    ['a***@a-church.org', 'b***@b-church.org', 'c***@c-church.org']);
  const bPeek = a.L.list(d, 2, MON, { viewer: { role: 'owner', tenant_id: 3 } })
    .items.find(i => i.kind === 'email');
  assert.deepEqual(bPeek.recipient_sample_masked, []);
  // B sees none of it anywhere
  const A = require('../src/lib/agents/automationStepA');
  const bList = A.list(d, 3);
  assert.ok(!JSON.stringify(bList).includes('alpha@'));
  assert.ok(bList.instructions.every(i => i.tenant_id === 3));
  assert.equal(b.D.listDrafts(d, 3).length, 0);
  assert.equal(b.L.list(d, 3, MON).counts.total, 0);
  assert.equal(b.L.decide(d, 3, 'email', em.id, 'approve', { env: ALL_ON }).error, 'not_found');
  assert.equal(b.D.preferences(d, 3).program, 'faithshield_ai'); // own row, set by ready()
  a.D.saveProgram(d, 2, 'armor_bearer');
  assert.equal(b.D.preferences(d, 3).program, 'faithshield_ai'); // unchanged
  assert.equal(A.settings(d, 3).ai_spend_cap_cents, 500);
  a.C.updateSettings(d, 2, { ai_spend_cap_cents: 111 });
  assert.equal(A.settings(d, 3).ai_spend_cap_cents, 500); // B cap untouched
  // B enrichment never touches A kept contacts
  const item = d.prepare("SELECT id FROM automation_pool_items WHERE tenant_id=2").get();
  d.prepare("UPDATE automation_pool_items SET status='kept' WHERE id=?").run(item.id);
  d.prepare("UPDATE automation_pool_contacts SET status='kept' WHERE tenant_id=2").run();
  let fetched = 0;
  const er = await b.E.runEnrichment(d, 3, { env: ALL_ON, now: MON,
    enrichFn: async () => { fetched++; return null; } });
  assert.equal(er.attempted, 0); assert.equal(fetched, 0);
  assert.equal(d.prepare('SELECT enriched_at FROM automation_pool_contacts WHERE tenant_id=2').get().enriched_at, null);
  // minute pool is per tenant
  const month = new Date().toISOString().slice(0, 7);
  d.prepare("INSERT INTO video_jobs(tenant_id,script,duration_s,status,created_at) VALUES(2,'x',600,'completed',?)")
    .run(month + '-02T00:00:00.000Z');
  assert.equal(a.T.status(d, 2).minute_pool.used_minutes, 10);
  assert.equal(b.T.status(d, 3).minute_pool.used_minutes, 0);
  assert.equal(b.T.status(d, 3).minute_pool.base_minutes, 10); // heavy10 pool
  assert.equal(a.T.status(d, 2).minute_pool.base_minutes, 30); // heavy30 pool
});

test('DNS rebinding: checked IP pinned, Host + SNI stay the real hostname', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const { pinnedOptions, pinnedRequest, checkUrlSafe, makeSafeFetch } = E._test;
  const opts = pinnedOptions('https://church.example.org/contact',
    { headers: { 'User-Agent': 'test' } }, ['93.184.216.34']);
  assert.equal(opts.hostname, 'church.example.org');
  assert.equal(opts.servername, 'church.example.org');
  assert.equal(opts.headers.Host, 'church.example.org');
  // even if a second DNS answer would rebind to loopback, the pinned
  // lookup only ever returns the checked address
  await new Promise((resolve, reject) => {
    opts.lookup('church.example.org', { all: true }, (err, addrs) => {
      try { assert.deepEqual(addrs, [{ address: '93.184.216.34', family: 4 }]); resolve(); }
      catch (e) { reject(e); }
    });
  });
  await new Promise((resolve, reject) => {
    opts.lookup('church.example.org', (err, addr, family) => {
      try { assert.equal(addr, '93.184.216.34'); assert.equal(family, 4); resolve(); }
      catch (e) { reject(e); }
    });
  });
  // real pinned transport against a local server, reached by NAME
  // through the pin (name itself does not resolve anywhere public)
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Grace</title> host=' + req.headers.host);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const res = await pinnedRequest('http://pinned.example.org:' + port + '/',
      { headers: {} }, ['127.0.0.1']);
    assert.equal(res.status, 200);
    const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
    assert.ok(text.includes('host=pinned.example.org:' + port));
  } finally { srv.close(); }
  // safeFetch hands the CHECKED addresses to the pinned transport
  let seen = null;
  const sf = makeSafeFetch({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    pinnedRequest: async (url, init, addresses) => {
      seen = addresses;
      return { ok: true, status: 200, headers: { get: () => null },
        arrayBuffer: async () => Buffer.from('<title>x</title>') };
    },
  }, {});
  const out = await sf('https://church.example.org/');
  assert.equal(out.status, 200);
  assert.deepEqual(seen, ['93.184.216.34']);
  const verdict = await checkUrlSafe('https://church.example.org/',
    async () => [{ address: '10.0.0.5', family: 4 }]);
  assert.equal(verdict.ok, false); assert.equal(verdict.unsafe, true);
});

test('real CSRF + router per tenant; house-only surfaces stay house-only', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const { db: liveDb } = require('../src/db');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql',
    '058_social_drafts_step5.sql', '059_approval_list_step6.sql',
    '060_open_all_customers_step7.sql', '061_social_metering.sql']) {
    liveDb.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  try {
    liveDb.exec(`CREATE TABLE IF NOT EXISTS scribe_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL, draft_type TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  } catch (e) { /* real table already migrated */ }
  const app = express(); app.use(express.json());
  app.use((req, res, next) => {
    const id = +(req.get('x-test-tenant') || 1);
    req.tenant = { id, plan: id === 2 ? 'heavy30' : id === 3 ? 'heavy10' : 'starter' };
    req.user = { role: req.get('x-test-role') || 'admin' };
    next();
  });
  const { requireRole } = require('../src/middleware/auth');
  app.use('/api/agents/automation', csrfCheck, requireRole('admin'),
    require('../src/routes/automationStepA'));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  const BROKEN = { 'Content-Type': 'application/json' };
  const H2 = { ...SCREEN, 'x-test-tenant': '2' };
  try {
    let r = await fetch(base + '/api/agents/automation/tenant/enabled',
      { method: 'PUT', headers: { ...BROKEN, 'x-test-tenant': '2' }, body: '{"enabled":true}' });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'csrf_check_failed');
    r = await fetch(base + '/api/agents/automation/tenant/enabled',
      { method: 'PUT', headers: H2, body: JSON.stringify({ enabled: true, by: 'owner' }) });
    assert.equal(r.status, 200);
    const st = await r.json();
    assert.equal(st.agents_enabled, true); assert.equal(st.plan, 'heavy30');
    assert.equal(st.limits.social_per_day, 6); assert.equal(st.is_house, false);
    // customer instruction lands on customer tenant only
    r = await fetch(base + '/api/agents/automation/instructions',
      { method: 'POST', headers: H2, body: JSON.stringify({ words: 'customer two job' }) });
    assert.equal(r.status, 201); assert.equal((await r.json()).instruction.tenant_id, 2);
    r = await fetch(base + '/api/agents/automation', { headers: { 'x-test-tenant': '3' } });
    const other = await r.json();
    assert.ok(!JSON.stringify(other.instructions).includes('customer two job'));
    assert.equal(other.tenant.is_house, false);
    // viewer role refused
    r = await fetch(base + '/api/agents/automation',
      { headers: { 'x-test-tenant': '2', 'x-test-role': 'viewer' } });
    assert.equal(r.status, 403);
    // switches OFF: customer run refused, nothing executed
    r = await fetch(base + '/api/agents/automation/social/run',
      { method: 'POST', headers: H2, body: '{}' });
    assert.equal(r.status, 409); assert.equal((await r.json()).reason, 'kill_switch_off');
  } finally { srv.close(); }
  // agents.js: automation mounts before houseOnly, rest stays house-only
  const agentsSrc = fs.readFileSync(path.join(root, 'src/routes/agents.js'), 'utf8');
  assert.ok(agentsSrc.indexOf("router.use('/automation'") < agentsSrc.indexOf('router.use(houseOnly)'));
  assert.ok(agentsSrc.includes("router.get('/morning-read'"));
  // wallet alarm route still house-admin only; screen only fetches it for house
  const videosSrc = fs.readFileSync(path.join(root, 'src/routes/videos.js'), 'utf8');
  assert.ok(videosSrc.includes("req.tenant.id !== 1"));
  const screen = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!screen.includes('confirm('));
  assert.ok(screen.includes('if(d.tenant&&d.tenant.is_house)fetch(\'/api/videos/wallet-status\')'));
  for (const id of ['agents-enable', 'agents-disable', 'tenant-status']) {
    assert.ok(screen.includes('id="' + id + '"'), id);
    assert.ok(screen.includes("getElementById('" + id + "')"), id + ' handler');
  }
  assert.ok(screen.includes("send('PUT','/api/agents/automation/tenant/enabled'"));
});
