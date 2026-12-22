'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-enrich-')), 'test.db');
delete process.env.MANNA_AUTOMATION; delete process.env.MANNA_AUTO_ENRICH;
function db() {
  const d = new DatabaseSync(':memory:');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql']) {
    d.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  d.exec("CREATE TABLE email_dead_list(email TEXT, reason TEXT, source TEXT, created_at TEXT)");
  d.exec("CREATE TABLE influencers(id INTEGER PRIMARY KEY, tenant_id INTEGER, email TEXT)");
  return d;
}
const ON = { MANNA_AUTOMATION: '1', MANNA_AUTO_ENRICH: '1' };
const MON = new Date('2026-12-21T12:00:00Z'); // Monday
function ready(d, tenant, words) {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3');
  const E = require('../src/lib/agents/enrichmentStep4');
  const p = S.propose(d, tenant, words || 'collect faith-based influencers, public email, youtube');
  S.confirm(d, tenant, p.instruction.id, true);
  C.updateSettings(d, tenant, { ai_spend_cap_cents: 500 });
  E.firstRunOk(d, tenant, 'michael');
  return { S, C, E, id: p.instruction.id };
}
function poolWith(d, tenant, instructionId, status, emails) {
  const item = d.prepare('INSERT INTO automation_pool_items(tenant_id,instruction_id,found,status) VALUES(?,?,?,?)')
    .run(tenant, instructionId, emails.length, status);
  for (const e of emails) {
    d.prepare('INSERT INTO automation_pool_contacts(tenant_id,pool_item_id,email,vetted,status) VALUES(?,?,?,?,?)')
      .run(tenant, item.lastInsertRowid, e, 1, status);
  }
  return item.lastInsertRowid;
}
test('gates: only 1 enables, cap null, separate first-run OK, weekend all stop before fetch', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const C = require('../src/lib/agents/collectorStep3');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['a@church.org']);
  let called = 0; const fn = async () => { called++; return null; };
  for (const env of [{}, { MANNA_AUTOMATION: '1' }, { MANNA_AUTO_ENRICH: '1' },
    { MANNA_AUTOMATION: 'true', MANNA_AUTO_ENRICH: '1' },
    { MANNA_AUTOMATION: '1', MANNA_AUTO_ENRICH: 'yes' },
    { MANNA_AUTOMATION: '1 ', MANNA_AUTO_ENRICH: '1' }]) {
    assert.equal((await E.runEnrichment(d, 1, { env, now: MON, enrichFn: fn })).reason, 'kill_switch_off');
  }
  C.updateSettings(d, 1, { ai_spend_cap_cents: '' }); // empty = null = do not run
  assert.equal((await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: fn })).reason, 'spend_cap_not_set');
  C.updateSettings(d, 1, { ai_spend_cap_cents: 500 });
  d.prepare('UPDATE automation_settings SET enrich_first_run_ok_at=NULL').run();
  C.firstRunOk(d, 1, 'michael'); // collection OK does not satisfy enrichment lane
  assert.equal((await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: fn })).reason, 'first_run_waiting_michael_ok');
  E.firstRunOk(d, 1, 'michael');
  assert.equal((await E.runEnrichment(d, 1, { env: ON, now: new Date('2026-12-26T12:00:00Z'), enrichFn: fn })).reason, 'weekend_weekdays_only');
  assert.equal(called, 0);
});
test('kept leads only: pooled, discarded, unconfirmed, handle-only never enriched', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const S = require('../src/lib/agents/scribeFrontDoor');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'pooled', ['p@a.org']);
  poolWith(d, 1, id, 'discarded', ['x@b.org']);
  const un = S.propose(d, 1, 'collect pastors, public email, youtube'); // never confirmed
  poolWith(d, 1, un.instruction.id, 'kept', ['u@c.org']);
  const ho = ready(d, 1, 'collect pastors, handle only, youtube');
  poolWith(d, 1, ho.id, 'kept', ['h@d.org']);
  let called = 0;
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: async () => { called++; return null; } });
  assert.equal(r.attempted, 0); assert.equal(called, 0);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_contacts WHERE enriched_at IS NOT NULL').get().n, 0);
});
test('enrich kept: site name filled, new addresses vetted into a new pooled item, counts only in audit', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['pastor@church.org', 'wife@gmail.com', 'solo@nowhere.org']);
  d.prepare("INSERT INTO email_dead_list(email) VALUES('dead@church.org')").run();
  d.prepare("INSERT INTO influencers(tenant_id,email) VALUES(1,'lead@church.org')").run();
  const seen = [];
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: async domain => {
    seen.push(domain);
    if (domain === 'church.org') return { name: 'Grace Church', url: 'https://church.org',
      emails: ['pastor@church.org', 'office@church.org', 'dead@church.org', 'lead@church.org', 'info@church.org'] };
    return null;
  } });
  assert.deepEqual(seen.sort(), ['church.org', 'nowhere.org']); // gmail never fetched
  assert.equal(r.attempted, 3); assert.equal(r.enriched, 1); assert.equal(r.no_data, 1); assert.equal(r.skipped, 1);
  assert.equal(r.added, 2); // office + info (both role-flagged, vetted=0); pastor dupe, dead, existing lead gated
  assert.equal(r.gated.duplicate_pool, 1); assert.equal(r.gated.dead_list, 1);
  assert.equal(r.gated.duplicate_existing_lead, 1); assert.equal(r.gated.role_address_flagged, 2);
  const kept = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='pastor@church.org'").get();
  assert.equal(kept.site_name, 'Grace Church'); assert.equal(kept.enrich_status, 'enriched');
  const freemail = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='wife@gmail.com'").get();
  assert.equal(freemail.enrich_status, 'skipped_no_site'); assert.equal(freemail.site_name, null);
  const nodata = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='solo@nowhere.org'").get();
  assert.equal(nodata.enrich_status, 'no_data'); assert.equal(nodata.site_name, null); // unknown stays unknown
  const item = d.prepare("SELECT * FROM automation_pool_items WHERE status='pooled'").get();
  assert.ok(item, 'new addresses wait pooled, never auto-kept');
  assert.ok(!item.sample_masked.includes('office@church.org'));
  const info = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='info@church.org'").get();
  assert.equal(info.vetted, 0); assert.equal(info.status, 'pooled');
  const audit = d.prepare("SELECT detail FROM automation_audit WHERE action='enrich_daily'").get();
  assert.ok(!audit.detail.includes('@'), 'audit counts only, no addresses');
  assert.ok(!JSON.stringify(r).includes('@'), 'summary counts only, no addresses');
  const run = d.prepare('SELECT * FROM automation_enrich_runs').get();
  assert.equal(run.tokens_in, 0); assert.equal(run.tokens_out, 0);
  assert.equal(run.ai_model, 'none-no-ai'); assert.equal(run.ai_cost_cents, 0); assert.equal(run.metered, 1);
  const again = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: async () => { throw new Error('must not fetch'); } });
  assert.equal(again.attempted, 0); // once per contact
});
test('default path reuses existing enrichSite: domain site fetch, title name, contact page emails, no model', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['pastor@gracechurch.org']);
  const urls = [];
  const fakeFetch = async url => {
    urls.push(url);
    const html = url.endsWith('/contact')
      ? '<title>Contact</title> Reach us: hello@gracechurch.org'
      : '<title>Grace Church - Home</title> Welcome';
    return { ok: true, arrayBuffer: async () => Buffer.from(html) };
  };
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }]; // public, faked DNS
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON, fetch: fakeFetch, lookup, noDelay: true });
  assert.equal(r.enriched, 1); assert.equal(r.added, 1);
  assert.ok(urls[0] === 'https://gracechurch.org/');
  const kept = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='pastor@gracechurch.org'").get();
  assert.equal(kept.site_name, 'Grace Church');
});
test('tenant A never touches tenant B: contacts, settings, runs, audit, dedupe', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db();
  const a = ready(d, 1); const b = ready(d, 2);
  poolWith(d, 1, a.id, 'kept', ['pastor@church.org']);
  poolWith(d, 2, b.id, 'kept', ['pastor@church.org', 'other@church.org']);
  d.prepare("INSERT INTO influencers(tenant_id,email) VALUES(2,'new@church.org')").run(); // B lead must not block A
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON,
    enrichFn: async () => ({ name: 'Grace', emails: ['new@church.org'] }) });
  assert.equal(r.attempted, 1); assert.equal(r.added, 1);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_contacts WHERE tenant_id=2 AND enriched_at IS NOT NULL').get().n, 0);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_enrich_runs WHERE tenant_id=2').get().n, 0);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM automation_audit WHERE tenant_id=2 AND action LIKE 'enrich%' AND action!='enrich_first_run_ok'").get().n, 0);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM automation_pool_contacts WHERE tenant_id=1 AND email='new@church.org'").get().n, 1);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM automation_pool_contacts WHERE tenant_id=2 AND email='new@church.org'").get().n, 0);
  assert.equal(E.status(d, 2, ON, MON).eligible_kept, 2);
});
test('per-job and daily limits, spend cap reached by collection metering', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const C = require('../src/lib/agents/collectorStep3');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', Array.from({ length: 30 }, (_, i) => 'p' + i + '@church' + i + '.org'));
  let r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: async () => null });
  assert.equal(r.attempted, 25); // per-job daily batch
  r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: async () => null });
  assert.equal(r.attempted, 0); // job limit for the day reached
  const d2 = db(); const j2 = ready(d2, 1);
  C.updateSettings(d2, 1, { daily_ceiling: 2 });
  poolWith(d2, 1, j2.id, 'kept', ['a@a.org', 'b@b.org', 'c@c.org']);
  r = await E.runEnrichment(d2, 1, { env: ON, now: MON, enrichFn: async () => null });
  assert.equal(r.attempted, 2); // daily ceiling
  r = await E.runEnrichment(d2, 1, { env: ON, now: MON, enrichFn: async () => null });
  assert.equal(r.reason, 'daily_ceiling_reached');
  const d3 = db(); const j3 = ready(d3, 1);
  poolWith(d3, 1, j3.id, 'kept', ['a@a.org']);
  d3.prepare("INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,ai_cost_cents,metered) VALUES(1,?,'2026-12-21',500,1)").run(j3.id);
  let called = 0;
  r = await E.runEnrichment(d3, 1, { env: ON, now: MON, enrichFn: async () => { called++; return null; } });
  assert.equal(r.reason, 'spend_cap_reached'); assert.equal(called, 0); // same cap as collection
});
test('one pass at a time; failed write rolls back everything', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['a@church.org']);
  let release; const slow = () => new Promise(res => { release = () => res(null); });
  const first = E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: slow });
  const second = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: slow });
  assert.equal(second.reason, 'already_running');
  release(); assert.equal((await first).attempted, 1);
  const d2 = db(); const j2 = ready(d2, 1);
  poolWith(d2, 1, j2.id, 'kept', ['a@church.org']);
  d2.exec("CREATE TRIGGER boom BEFORE INSERT ON automation_pool_contacts WHEN NEW.email='boom@church.org' BEGIN SELECT RAISE(ABORT,'boom'); END");
  const r = await E.runEnrichment(d2, 1, { env: ON, now: MON,
    enrichFn: async () => ({ name: 'Grace', emails: ['boom@church.org'] }) });
  assert.equal(r.attempted, 0);
  assert.equal(d2.prepare('SELECT COUNT(*) n FROM automation_pool_contacts WHERE enriched_at IS NOT NULL').get().n, 0);
  assert.equal(d2.prepare('SELECT COUNT(*) n FROM automation_enrich_runs').get().n, 0);
  assert.equal(d2.prepare("SELECT COUNT(*) n FROM automation_pool_items WHERE status='pooled'").get().n, 0);
});
test('real CSRF middleware + real router on enrich routes; every added button wired, no confirm()', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const { db: liveDb } = require('../src/db');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql']) {
    liveDb.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tenant = { id: +(req.get('x-test-tenant') || 1) }; next(); });
  app.use('/api/agents/automation', csrfCheck, require('../src/routes/automationStepA'));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  const BROKEN = { 'Content-Type': 'application/json' };
  try {
    for (const url of ['/enrich/run', '/enrich/first-run-ok']) {
      let r = await fetch(base + '/api/agents/automation' + url, { method: 'POST', headers: BROKEN, body: '{}' });
      assert.equal(r.status, 403, url); assert.equal((await r.json()).error, 'csrf_check_failed');
    }
    let r = await fetch(base + '/api/agents/automation/enrich/first-run-ok',
      { method: 'POST', headers: SCREEN, body: JSON.stringify({ by: 'michael' }) });
    assert.equal(r.status, 200); assert.ok((await r.json()).settings.enrich_first_run_ok_at);
    r = await fetch(base + '/api/agents/automation/enrich/run',
      { method: 'POST', headers: SCREEN, body: '{}' });
    assert.equal(r.status, 409); // kill switches OFF in this process: nothing runs
    assert.equal((await r.json()).reason, 'kill_switch_off');
    r = await fetch(base + '/api/agents/automation/enrich/status');
    assert.equal(r.status, 200);
    const st = await r.json();
    assert.equal(st.switches.enrich, false); assert.equal(st.gate.reason, 'kill_switch_off');
    assert.match(st.method, /no model/);
    r = await fetch(base + '/api/agents/automation/enrich/run',
      { method: 'POST', headers: { ...SCREEN, 'x-test-tenant': '2' }, body: '{}' });
    // Step 7: customer tenant serves itself; switches OFF still stop it.
    assert.equal(r.status, 409); assert.equal((await r.json()).reason, 'kill_switch_off');
  } finally { srv.close(); }
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!s.includes('confirm('));
  for (const id of ['enrich-run', 'enrich-first-run-ok']) {
    assert.ok(s.includes('id="' + id + '"'), id);
    assert.ok(s.includes("getElementById('" + id + "')"), id + ' handler');
    assert.ok(s.includes(id + "');if(") || s.includes(id + "');"), id);
  }
  assert.ok(s.includes("erun.onclick=function()"), 'run handler');
  assert.ok(s.includes("efro.onclick=function()"), 'first-run handler');
  assert.ok(s.includes("send('POST','/api/agents/automation/enrich/first-run-ok'"));
  assert.ok(s.includes("fetch('/api/agents/automation/enrich/run',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'}"));
  assert.ok(s.includes('kept leads only'));
  assert.ok(s.includes('nothing sent'));
});
test('status honest: switches off, cap null, eligible kept counted', () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db();
  const st = E.status(d, 1, {}, MON);
  assert.equal(st.switches.enrich, false);
  assert.equal(st.gate.reason, 'kill_switch_off');
  assert.equal(st.settings.ai_spend_cap_cents, null);
  assert.equal(st.eligible_kept, 0);
  assert.equal(st.batch_per_job_per_day, 25);
});
test('SSRF shape gate: planted internal addresses gated skipped_unsafe_host, never fetched', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  const planted = ['x@127.0.0.1', 'x@169.254.169.254', 'x@10.0.0.5', 'x@192.168.1.1',
    'x@172.16.0.1', 'x@metadata.google.internal', 'x@localhost.localdomain',
    'x@intranet', 'x@printer.local', 'x@host.localhost', 'x@0177.0.0.1'];
  poolWith(d, 1, id, 'kept', planted);
  let called = 0;
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON,
    enrichFn: async () => { called++; return null; } });
  assert.equal(called, 0); // enrichFn never sees an unsafe domain
  assert.equal(r.attempted, planted.length);
  assert.equal(r.skipped, planted.length);
  assert.equal(r.gated.skipped_unsafe_host, planted.length);
  assert.equal(r.enriched, 0); assert.equal(r.no_data, 0);
  const rows = d.prepare('SELECT enrich_status, enrich_attempts FROM automation_pool_contacts').all();
  assert.ok(rows.every(row => row.enrich_status === 'skipped_unsafe_host' && row.enrich_attempts === 0));
  const run = d.prepare('SELECT gated_json FROM automation_enrich_runs').get();
  assert.equal(JSON.parse(run.gated_json).skipped_unsafe_host, planted.length);
  const audit = d.prepare("SELECT detail FROM automation_audit WHERE action='enrich_daily'").get();
  assert.ok(audit.detail.includes('unsafe=' + planted.length));
  assert.ok(!audit.detail.includes('@')); // counts only
  // final: a later run does not retry unsafe hosts
  const again = await E.runEnrichment(d, 1, { env: ON, now: new Date('2026-12-22T12:00:00Z'),
    enrichFn: async () => { called++; return null; } });
  assert.equal(again.attempted, 0); assert.equal(called, 0);
});
test('SSRF unit: unsafeHost and isBlockedIp ranges, v4 and v6', () => {
  const { unsafeHost, isBlockedIp } = require('../src/lib/agents/enrichmentStep4')._test;
  for (const h of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '8.8.8.8', // IP literal even if public
    '[::1]', '::1', 'fc00::1', 'fe80::1', 'localhost', 'intranet',
    'metadata.google.internal', 'a.local', 'a.localdomain', 'a.localhost',
    '0177.0.0.1', '2130706433', '0x7f000001', 'bad_host.org', '-bad.org', 'a..org', '']) {
    assert.equal(unsafeHost(h), true, h);
  }
  for (const h of ['church.org', 'sub.grace-church.org', 'xn--nxasmq6b.example.com']) {
    assert.equal(unsafeHost(h), false, h);
  }
  for (const ip of ['0.0.0.0', '10.1.2.3', '127.0.0.1', '100.64.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    'not-an-ip']) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
});
test('SSRF DNS: host resolving private/loopback/link-local refused, mixed answers refused', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const { checkUrlSafe } = E._test;
  const pub = [{ address: '93.184.216.34', family: 4 }];
  assert.equal((await checkUrlSafe('https://church.org/', async () => pub)).ok, true);
  for (const bad of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1',
    '172.20.0.1', '::1', 'fc00::1', 'fe80::1']) {
    const v = await checkUrlSafe('https://church.org/', async () => [{ address: bad }]);
    assert.equal(v.ok, false, bad); assert.equal(v.unsafe, true, bad);
  }
  const mixed = await checkUrlSafe('https://church.org/',
    async () => [...pub, { address: '10.0.0.5' }]);
  assert.equal(mixed.unsafe, true); // ANY bad answer refuses the host
  const nx = await checkUrlSafe('https://church.org/',
    async () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; });
  assert.equal(nx.notFound, true);
  const again = await checkUrlSafe('https://church.org/',
    async () => { const e = new Error('again'); e.code = 'EAI_AGAIN'; throw e; });
  assert.equal(again.transient, true);
  // scheme / port / credentials refused before DNS is even asked
  let asked = 0; const lookup = async () => { asked++; return pub; };
  for (const u of ['file:///etc/passwd', 'gopher://church.org/', 'https://church.org:2375/',
    'https://user:pass@church.org/', 'https://127.0.0.1/', 'https://[::1]/']) {
    assert.equal((await checkUrlSafe(u, lookup)).unsafe, true, u);
  }
  assert.equal(asked, 0);
});
test('SSRF redirects: manual, every hop rechecked, max 3, internal bounce never fetched', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['pastor@bounce.org']);
  const fetched = [];
  const fakeFetch = async url => {
    fetched.push(url);
    if (url.startsWith('https://bounce.org/')) { // homepage and /contact both bounce internal
      return { ok: false, status: 302, headers: { get: () => 'https://169.254.169.254/latest/meta-data/' },
        arrayBuffer: async () => Buffer.alloc(0) };
    }
    return { ok: true, status: 200, headers: { get: () => null },
      arrayBuffer: async () => Buffer.from('<title>Internal</title> secret@bounce.org') };
  };
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON, fetch: fakeFetch, lookup, noDelay: true });
  assert.ok(fetched.length >= 1 && fetched.every(u => u.startsWith('https://bounce.org/')),
    'metadata hop never requested: ' + fetched.join(','));
  assert.equal(r.enriched, 0); assert.equal(r.added, 0);
  assert.equal(r.gated.skipped_unsafe_host, 1);
  const kept = d.prepare("SELECT enrich_status FROM automation_pool_contacts WHERE email='pastor@bounce.org'").get();
  assert.equal(kept.enrich_status, 'skipped_unsafe_host');
  // redirect chain: 3 hops followed, 4th refused
  const { makeSafeFetch } = E._test;
  const chain = n => async url => {
    const i = Number(new URL(url).searchParams.get('i') || 0);
    if (i < n) return { ok: false, status: 301,
      headers: { get: () => 'https://church.org/?i=' + (i + 1) },
      arrayBuffer: async () => Buffer.alloc(0) };
    return { ok: true, status: 200, headers: { get: () => null },
      arrayBuffer: async () => Buffer.from('done') };
  };
  let stats = {};
  let res = await makeSafeFetch({ fetch: chain(3), lookup }, stats)('https://church.org/?i=0');
  assert.equal(res.status, 200); assert.equal(stats.answered, 1);
  stats = {};
  res = await makeSafeFetch({ fetch: chain(9), lookup }, stats)('https://church.org/?i=0');
  assert.equal(res.status, 0); assert.equal(stats.transient, 1); // too many hops: retry-once bucket
  // redirect to a name that resolves private: refused at that hop
  const toPrivate = async url => url.includes('start')
    ? { ok: false, status: 302, headers: { get: () => 'https://rebind.org/' },
        arrayBuffer: async () => Buffer.alloc(0) }
    : { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('x') };
  const rebindLookup = async host => host === 'rebind.org'
    ? [{ address: '10.0.0.5' }] : [{ address: '93.184.216.34' }];
  stats = {};
  res = await makeSafeFetch({ fetch: toPrivate, lookup: rebindLookup }, stats)('https://church.org/start');
  assert.equal(res.status, 0); assert.equal(stats.unsafe, 1);
});
test('transient fetch failure retries once next day, second failure final no_data', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['pastor@flaky.org', 'solo@down.org']);
  const TUE = new Date('2026-12-22T12:00:00Z'); const WED = new Date('2026-12-23T12:00:00Z');
  let calls = [];
  const down = async domain => { calls.push(domain); throw new Error('socket reset'); };
  let r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: down });
  assert.equal(r.attempted, 2); assert.equal(r.no_data, 0); assert.equal(r.retry_scheduled, 2);
  assert.equal(r.gated.fetch_failed_retry, 2);
  let rows = d.prepare('SELECT email, enrich_status, enrich_attempts, enrich_retry_day FROM automation_pool_contacts ORDER BY email').all();
  assert.ok(rows.every(row => row.enrich_status === 'fetch_failed_retry' &&
    row.enrich_attempts === 1 && row.enrich_retry_day === '2026-12-22'));
  // same day: no re-fetch
  calls = [];
  r = await E.runEnrichment(d, 1, { env: ON, now: MON, enrichFn: down });
  assert.equal(r.attempted, 0); assert.deepEqual(calls, []);
  // next day: flaky recovers and enriches, down fails again -> final no_data
  r = await E.runEnrichment(d, 1, { env: ON, now: TUE, enrichFn: async domain => {
    if (domain === 'flaky.org') return { name: 'Flaky Church', emails: ['office@flaky.org'] };
    throw new Error('still down');
  } });
  assert.equal(r.attempted, 2); assert.equal(r.enriched, 1); assert.equal(r.no_data, 1);
  assert.equal(r.retry_scheduled, 0);
  const flaky = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='pastor@flaky.org'").get();
  assert.equal(flaky.enrich_status, 'enriched'); assert.equal(flaky.site_name, 'Flaky Church');
  assert.equal(flaky.enrich_attempts, 2); assert.equal(flaky.enrich_retry_day, null);
  const downRow = d.prepare("SELECT * FROM automation_pool_contacts WHERE email='solo@down.org'").get();
  assert.equal(downRow.enrich_status, 'no_data'); assert.equal(downRow.enrich_attempts, 2);
  // day after: nothing left, no third try
  r = await E.runEnrichment(d, 1, { env: ON, now: WED, enrichFn: down });
  assert.equal(r.attempted, 0);
});
test('default path transient: 5xx/network retry bucket, answered-no-email final no_data', async () => {
  const E = require('../src/lib/agents/enrichmentStep4');
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const d = db(); const { id } = ready(d, 1);
  poolWith(d, 1, id, 'kept', ['a@err500.org', 'b@quiet.org']);
  const fakeFetch = async url => {
    if (url.includes('err500.org')) {
      return { ok: false, status: 503, headers: { get: () => null },
        arrayBuffer: async () => Buffer.alloc(0) };
    }
    return { ok: true, status: 200, headers: { get: () => null },
      arrayBuffer: async () => Buffer.from('<title>Quiet</title> no addresses here') };
  };
  const r = await E.runEnrichment(d, 1, { env: ON, now: MON, fetch: fakeFetch, lookup, noDelay: true });
  assert.equal(r.retry_scheduled, 1); assert.equal(r.no_data, 1);
  assert.equal(d.prepare("SELECT enrich_status FROM automation_pool_contacts WHERE email='a@err500.org'").get()
    .enrich_status, 'fetch_failed_retry');
  assert.equal(d.prepare("SELECT enrich_status FROM automation_pool_contacts WHERE email='b@quiet.org'").get()
    .enrich_status, 'no_data');
});
