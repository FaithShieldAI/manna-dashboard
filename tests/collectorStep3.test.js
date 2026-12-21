'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const path = require('path');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
function db() {
  const d = new DatabaseSync(':memory:');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql', '055_collector_step3.sql']) {
    d.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  d.exec("CREATE TABLE email_dead_list(email TEXT, reason TEXT, source TEXT, created_at TEXT)");
  d.exec("CREATE TABLE influencers(id INTEGER PRIMARY KEY, tenant_id INTEGER, email TEXT)");
  return d;
}
const ON = { MANNA_AUTOMATION: '1', MANNA_AUTO_COLLECT: '1' };
const MON = new Date('2026-12-21T12:00:00Z'); // Monday
function ready(d, words) {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3');
  const p = S.propose(d, 1, words || 'collect faith-based influencers, public email, youtube');
  S.confirm(d, 1, p.instruction.id, true);
  C.updateSettings(d, 1, { ai_spend_cap_cents: 500 });
  C.firstRunOk(d, 1, 'michael');
  return { S, C, id: p.instruction.id };
}
test('gates: switches off, cap null, first run, weekend all stop before source', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db();
  let called = 0; const src = async () => { called++; return { emails: [] }; };
  assert.equal((await C.runDaily(d, 1, { env: {}, now: MON, sourceFn: src })).reason, 'kill_switch_off');
  const { id } = ready(d);
  C.updateSettings(d, 1, { ai_spend_cap_cents: null });
  assert.equal((await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src })).reason, 'spend_cap_not_set');
  C.updateSettings(d, 1, { ai_spend_cap_cents: 500 });
  d.prepare('UPDATE automation_settings SET first_run_ok_at=NULL').run();
  assert.equal((await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src })).reason, 'first_run_waiting_michael_ok');
  C.firstRunOk(d, 1, 'michael');
  assert.equal((await C.runDaily(d, 1, { env: ON, now: new Date('2026-12-26T12:00:00Z'), sourceFn: src })).reason, 'weekend_weekdays_only');
  assert.equal(called, 0); assert.ok(id);
});
test('unconfirmed job never runs; job without contact type collects nothing', async () => {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3'); const d = db();
  C.updateSettings(d, 1, { ai_spend_cap_cents: 500 }); C.firstRunOk(d, 1, 'michael');
  S.propose(d, 1, 'collect faith-based influencers, public email');
  let called = 0; const src = async () => { called++; return { emails: ['a@b.com'] }; };
  assert.equal((await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src })).reason, 'no_confirmed_jobs');
  const p = S.propose(d, 1, 'collect faith-based influencers'); // no contact type stated
  S.confirm(d, 1, p.instruction.id, true);
  const r = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src });
  assert.equal(r.found, 0); assert.equal(called, 0);
});
test('all four contact types allowed; only public/business email jobs store addresses', async () => {
  const C = require('../src/lib/agents/collectorStep3');
  for (const ct of ['public email', 'business email', 'contact form', 'handle only']) {
    const d = db(); ready(d, 'collect faith-based influencers, ' + ct + ', youtube');
    const r = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: async () => ({ emails: ['x@y.org'] }) });
    assert.equal(r.found, 1, ct);
    const stored = d.prepare('SELECT COUNT(*) n FROM automation_pool_contacts').get().n;
    const pool = d.prepare('SELECT * FROM automation_pool_items').get();
    if (ct === 'public email' || ct === 'business email') {
      assert.equal(stored, 1, ct + ' pools the address');
    } else {
      assert.equal(stored, 0, ct + ' must NOT store emails');
      assert.equal(r.vetted, 0, ct);
      assert.ok(!pool.sample_masked.includes('y.org'), ct + ' sample holds no address');
      assert.equal(JSON.parse(pool.gated_json).email_not_stored_contact_type, 1, ct);
    }
  }
});
test('dedupe: existing leads and pool kept/discarded/pooled never come back; knownEmails passed to source', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db(); const { id } = ready(d);
  d.prepare("INSERT INTO influencers(tenant_id,email) VALUES(1,'Old@Lead.com'),(1,'lead2@x.com'),(2,'other-tenant@x.com')").run();
  const item = d.prepare('INSERT INTO automation_pool_items(tenant_id,instruction_id,found) VALUES(1,?,3)').run(id);
  for (const [e, st] of [['kept@x.com', 'kept'], ['disc@x.com', 'discarded'], ['pool@x.com', 'pooled']]) {
    d.prepare('INSERT INTO automation_pool_contacts(tenant_id,pool_item_id,email,status) VALUES(1,?,?,?)').run(item.lastInsertRowid, e, st);
  }
  let seenKnown = null;
  const r = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: async (job, limit, known) => {
    seenKnown = known;
    return { emails: ['old@lead.com', 'kept@x.com', 'disc@x.com', 'pool@x.com', 'new@x.com'] };
  } });
  for (const e of ['old@lead.com', 'lead2@x.com', 'kept@x.com', 'disc@x.com', 'pool@x.com']) {
    assert.ok(seenKnown.has(e), 'knownEmails has ' + e);
  }
  assert.ok(!seenKnown.has('other-tenant@x.com'), 'tenant scoped');
  assert.equal(r.vetted, 1);
  assert.equal(r.gated.duplicate_existing_lead, 1);
  assert.equal(r.gated.duplicate_pool, 3);
  const rows = d.prepare("SELECT email FROM automation_pool_contacts WHERE status='pooled' ORDER BY id").all().map(x => x.email);
  assert.deepEqual(rows, ['pool@x.com', 'new@x.com']); // only the new one added
});
test('one pass at a time: overlapping run refused, source called once, no double insert', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db(); ready(d);
  let calls = 0; let release;
  const slow = () => { calls++; return new Promise(res => { release = () => res({ emails: ['a@b.com'] }); }); };
  const first = C.runDaily(d, 1, { env: ON, now: MON, sourceFn: slow });
  const second = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: slow });
  assert.equal(second.reason, 'already_running');
  release();
  const r1 = await first;
  assert.equal(r1.found, 1); assert.equal(calls, 1);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_contacts').get().n, 1);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_collect_runs').get().n, 1);
});
test('transaction: a failed contact insert leaves no pool item, no contacts, no run row', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db(); ready(d);
  d.exec("CREATE TRIGGER boom BEFORE INSERT ON automation_pool_contacts WHEN NEW.email='boom@x.com' BEGIN SELECT RAISE(ABORT,'boom'); END");
  const r = await C.runDaily(d, 1, { env: ON, now: MON,
    sourceFn: async () => ({ emails: ['good@x.com', 'boom@x.com'] }) });
  assert.equal(r.jobs, 0); assert.equal(r.found, 0);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n, 0);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_contacts').get().n, 0);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_collect_runs').get().n, 0);
});
test('weekday and run day are Pacific, not UTC', async () => {
  const C = require('../src/lib/agents/collectorStep3');
  // 2026-12-26T04:00Z is Saturday UTC but Friday evening Pacific.
  assert.deepEqual(C.pacificDay(new Date('2026-12-26T04:00:00Z')), { day: '2026-12-25', weekend: false });
  assert.deepEqual(C.pacificDay(new Date('2026-12-26T20:00:00Z')), { day: '2026-12-26', weekend: true });
  const d = db(); ready(d);
  const r = await C.runDaily(d, 1, { env: ON, now: new Date('2026-12-26T04:00:00Z'),
    sourceFn: async () => ({ emails: ['a@b.com'] }) });
  assert.equal(r.ran, true); // Friday Pacific: weekdays-only gate passes
  assert.equal(d.prepare('SELECT run_day FROM automation_collect_runs').get().run_day, '2026-12-25');
});
test('vetting, ceiling, once per day, counts only in audit', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db(); ready(d);
  d.prepare("INSERT INTO email_dead_list(email) VALUES('dead@x.com')").run();
  C.updateSettings(d, 1, { daily_ceiling: 3 });
  const src = async () => ({ emails: ['Good@Example.com', 'good@example.com', 'info@church.org', 'dead@x.com', 'bad'], not_wired: ['tiktok'] });
  const r = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src });
  assert.equal(r.found, 3); // ceiling caps batch
  assert.equal(r.vetted, 1);
  const pool = d.prepare('SELECT * FROM automation_pool_items').get();
  assert.ok(!pool.sample_masked.includes('good@example.com')); // masked only
  const audit = d.prepare("SELECT detail FROM automation_audit WHERE action='collect_daily'").get();
  assert.ok(!audit.detail.includes('@'));
  const again = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: src });
  assert.equal(again.found, 0); // once per job per day / ceiling
});
test('real CSRF middleware on settings and first-run routes; buttons wired, no confirm()', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const C = require('../src/lib/agents/collectorStep3'); const d = db();
  const app = express(); app.use(express.json()); app.use(csrfCheck);
  app.put('/collect/settings', (req, res) => { try { res.json({ ok: true, settings: C.updateSettings(d, 1, req.body) }); } catch (e) { res.status(400).json({ ok: false, error: e.code }); } });
  app.post('/collect/first-run-ok', (req, res) => res.json({ ok: true, settings: C.firstRunOk(d, 1, req.body.by) }));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  try {
    let r = await fetch(base + '/collect/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403);
    r = await fetch(base + '/collect/settings', { method: 'PUT', headers: H, body: JSON.stringify({ ai_spend_cap_cents: 250, weekdays_only: false }) });
    assert.equal(r.status, 200); assert.equal((await r.json()).settings.ai_spend_cap_cents, 250);
    r = await fetch(base + '/collect/first-run-ok', { method: 'POST', headers: H, body: JSON.stringify({ by: 'michael' }) });
    assert.equal(r.status, 200); assert.ok((await r.json()).settings.first_run_ok_at);
  } finally { srv.close(); }
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!s.includes('confirm('));
  for (const id of ['set-save', 'first-run-ok']) {
    assert.ok(s.includes('id="' + id + '"'), id);
    assert.ok(s.includes("getElementById('" + id + "')"), id + ' handler');
  }
  assert.ok(s.includes('dollars per day'));
  assert.ok(s.includes('Weekdays only (Pacific time)'));
});
test('status honest about wired sources', () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db();
  const st = C.status(d, 1, {}, MON);
  assert.deepEqual(st.sources_wired, ['youtube']);
  assert.ok(st.sources_not_wired.includes('instagram'));
  assert.equal(st.gate.reason, 'kill_switch_off');
  assert.equal(st.settings.daily_ceiling, 250);
  assert.equal(st.settings.ai_spend_cap_cents, null);
});
test('token metering logged per run; cap uses metered cost; unmetered stated', async () => {
  const C = require('../src/lib/agents/collectorStep3'); const d = db(); ready(d);
  const r = await C.runDaily(d, 1, { env: ON, now: MON,
    sourceFn: async () => ({ emails: ['a@b.com', 'c@d.com'],
      usage: { tokens_in: 1000, tokens_out: 200, ai_model: 'test-model', ai_cost_cents: 600, metered: true } }) });
  assert.equal(r.tokens_in, 1000); assert.equal(r.ai_cost_cents, 600);
  assert.equal(r.cost_per_contact_cents, 300);
  const run = d.prepare('SELECT * FROM automation_collect_runs').get();
  assert.equal(run.metered, 1); assert.equal(run.ai_model, 'test-model');
  // metered cost 600 >= cap 500: next day-pass same day stops on cap
  const r2 = await C.runDaily(d, 1, { env: ON, now: MON, sourceFn: async () => ({ emails: [] }) });
  assert.equal(r2.reason, 'spend_cap_reached');
  const d2 = db(); ready(d2);
  const r3 = await C.runDaily(d2, 1, { env: ON, now: MON, sourceFn: async () => ({ emails: ['a@b.com'] }) });
  assert.equal(r3.unmetered_runs, 1); // no usage reported: unmetered, not $0 proof
  assert.equal(C.status(d2, 1, ON, MON).today_metering.unmetered_runs, 1);
});
