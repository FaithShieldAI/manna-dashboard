'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-social-')), 'test.db');
delete process.env.MANNA_AUTOMATION; delete process.env.MANNA_AUTO_SOCIAL;
function db() {
  const d = new DatabaseSync(':memory:');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql',
    '058_social_drafts_step5.sql', '060_open_all_customers_step7.sql',
    '061_social_metering.sql']) {
    d.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  d.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY, plan TEXT)");
  d.exec("INSERT INTO tenants VALUES(1,'starter'),(2,'heavy10'),(3,'heavy30'),(4,'starter'),(5,'pro'),(6,'mystery')");
  return d;
}
const ON = { MANNA_AUTOMATION: '1', MANNA_AUTO_SOCIAL: '1' };
const MON = new Date('2026-12-21T20:00:00Z'); // Monday, noon Pacific
function ready(d, tenant) {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3');
  const D = require('../src/lib/agents/socialDraftsStep5');
  S.savePreferences(d, tenant, { platforms: 'instagram, x', tone: 'warm and plain',
    frequency: 'daily', time_of_day: '9am' });
  D.saveProgram(d, tenant, 'faithshield_ai');
  C.updateSettings(d, tenant, { ai_spend_cap_cents: 500 });
  D.firstRunOk(d, tenant, 'michael');
  // Step 7: customer tenants must opt in (house exempt)
  require('../src/lib/agents/tenantAgentsStep7').setEnabled(d, tenant, true, 'owner');
  return { S, C, D };
}
const goodDraft = async () => ({ text: 'FaithShield AI is $8.99/mo. A quiet place to pray and read.',
  usage: { tokens_in: 100, tokens_out: 40, ai_model: 'test-model', ai_cost_cents: 2, metered: true } });

test('gates: switches, tier, cap, separate first-run OK, program, platforms, time, weekend', async () => {
  const d = db(); const { C, D } = ready(d, 2);
  let called = 0; const fn = async () => { called++; return goodDraft(); };
  for (const env of [{}, { MANNA_AUTOMATION: '1' }, { MANNA_AUTO_SOCIAL: '1' },
    { MANNA_AUTOMATION: 'true', MANNA_AUTO_SOCIAL: '1' }]) {
    assert.equal((await D.runSocial(d, 2, { env, now: MON, draftFn: fn })).reason, 'kill_switch_off');
  }
  ready(d, 4); // starter: social off
  assert.equal((await D.runSocial(d, 4, { env: ON, now: MON, draftFn: fn })).reason, 'tier_off');
  ready(d, 6); // unknown plan: off
  assert.equal((await D.runSocial(d, 6, { env: ON, now: MON, draftFn: fn })).reason, 'tier_off');
  // pro: Heavy 10 limits (Michael Dec 22, 2026), tier limit 3/day
  assert.equal(D.tierLimit('pro'), 3);
  assert.equal(D.tierLimit('influencer'), 3);
  assert.equal(D.tierLimit('agency'), 3);
  C.updateSettings(d, 2, { ai_spend_cap_cents: '' }); // empty = do not run
  assert.equal((await D.runSocial(d, 2, { env: ON, now: MON, draftFn: fn })).reason, 'spend_cap_not_set');
  C.updateSettings(d, 2, { ai_spend_cap_cents: 500 });
  d.prepare('UPDATE automation_settings SET social_first_run_ok_at=NULL WHERE tenant_id=2').run();
  C.firstRunOk(d, 2, 'michael'); // collection OK does not satisfy social lane
  assert.equal((await D.runSocial(d, 2, { env: ON, now: MON, draftFn: fn })).reason, 'first_run_waiting_ok');
  D.firstRunOk(d, 2, 'michael');
  D.saveProgram(d, 2, '');
  assert.equal((await D.runSocial(d, 2, { env: ON, now: MON, draftFn: fn })).reason, 'program_not_chosen');
  assert.throws(() => D.saveProgram(d, 2, 'two_fishes'), /program/); // not proven in code
  D.saveProgram(d, 2, 'faithshield_ai');
  const S = require('../src/lib/agents/scribeFrontDoor');
  S.savePreferences(d, 2, { platforms: 'carrier pigeon' });
  assert.equal((await D.runSocial(d, 2, { env: ON, now: MON, draftFn: fn })).reason, 'platforms_not_chosen');
  S.savePreferences(d, 2, { platforms: 'instagram' });
  // 15:00Z = 7am Pacific, before the saved 9am posting time
  assert.equal((await D.runSocial(d, 2, { env: ON, now: new Date('2026-12-21T15:00:00Z'), draftFn: fn })).reason, 'waiting_posting_time');
  assert.equal((await D.runSocial(d, 2, { env: ON, now: new Date('2026-12-26T20:00:00Z'), draftFn: fn })).reason, 'weekend_weekdays_only');
  assert.equal(called, 0);
});

test('tier limits: heavy10 3/day, heavy30 6/day, frequency caps lower, once per day', async () => {
  const d = db(); const { S, D } = ready(d, 2);
  S.savePreferences(d, 2, { frequency: '10/day' }); // frequency above tier: tier wins
  const r = await D.runSocial(d, 2, { env: ON, now: MON, draftFn: goodDraft });
  assert.equal(r.ran, true); assert.equal(r.drafted, 3); assert.equal(r.posted, 0);
  assert.equal((await D.runSocial(d, 2, { env: ON, now: MON, draftFn: goodDraft })).reason, 'already_ran_today');
  const d3 = db(); const r3 = ready(d3, 3);
  r3.S.savePreferences(d3, 3, { frequency: 'every day' }); // daily = 1, under tier 6
  assert.equal((await r3.D.runSocial(d3, 3, { env: ON, now: MON, draftFn: goodDraft })).drafted, 1);
  const d4 = db(); const r4 = ready(d4, 3);
  r4.S.savePreferences(d4, 3, { frequency: 'twice a day' });
  assert.equal((await r4.D.runSocial(d4, 3, { env: ON, now: MON, draftFn: goodDraft })).drafted, 2);
  // house tenant exempt from stored starter plan, heavy30 limit
  const dh = db(); const rh = ready(dh, 1);
  rh.S.savePreferences(dh, 1, { frequency: '9/day' });
  assert.equal(D.tierLimit(D.planFor(dh, 1)), 6);
  assert.equal((await rh.D.runSocial(dh, 1, { env: ON, now: MON, draftFn: goodDraft })).drafted, 6);
});

test('invented claims never reach the pool; proven price only; unknown price = no price', async () => {
  const d = db(); const { S, D } = ready(d, 3);
  S.savePreferences(d, 3, { frequency: '6/day' });
  const texts = [
    'FaithShield AI is only $4.99/mo today!',           // invented price
    'Join now and grow 10% every month!',               // invented percent
    'See https://example.com for FaithShield AI',       // invented link
    'FaithShield AI is $8.99/mo.',                      // proven, kept
    'FaithShield AI. Pray, read, rest.',                // no claim, kept
    'FaithShield AI, $8.99 a month for your family.',   // proven amount, kept
  ];
  let i = 0;
  const r = await D.runSocial(d, 3, { env: ON, now: MON,
    draftFn: async () => ({ text: texts[i++], usage: null, ai_model: 'test' }) });
  assert.equal(r.drafted, 3);
  assert.equal(r.gated.invented_price, 1);
  assert.equal(r.gated.invented_percent, 1);
  assert.equal(r.gated.invented_link, 1);
  const bodies = D.listDrafts(d, 3).map(x => x.body).join(' ');
  assert.ok(!bodies.includes('4.99') && !bodies.includes('10%') && !bodies.includes('example.com'));
  // armor_bearer: price unknown in code, any price is invented
  const d2 = db(); const r2 = ready(d2, 2);
  r2.D.saveProgram(d2, 2, 'armor_bearer');
  r2.S.savePreferences(d2, 2, { frequency: '3/day' });
  const out = await r2.D.runSocial(d2, 2, { env: ON, now: MON,
    draftFn: async () => ({ text: 'Armor Bearer is $19.99/mo.', usage: null }) });
  assert.equal(out.drafted, 0); assert.equal(out.gated.invented_price, 3);
  // prompt carries only proven facts
  const p = D.buildPrompt(D.PROGRAMS.armor_bearer, 'x', { tone: 'plain' });
  assert.match(p.user, /Do not state any price\./);
  assert.ok(!p.user.includes('$'));
});

test('metering: real usage recorded metered; no usage = unmetered, never $0 proof; cap blocks', async () => {
  const d = db(); const { S, D } = ready(d, 2);
  S.savePreferences(d, 2, { frequency: '3/day' });
  const r = await D.runSocial(d, 2, { env: ON, now: MON, draftFn: goodDraft });
  assert.equal(r.metered, true); assert.equal(r.tokens_in, 300); assert.equal(r.ai_cost_cents, 6);
  const run = d.prepare('SELECT * FROM automation_social_runs WHERE tenant_id=2').get();
  assert.equal(run.metered, 1); assert.equal(run.ai_model, 'test-model');
  const audit = d.prepare("SELECT detail FROM automation_audit WHERE action='social_daily'").get();
  assert.ok(!audit.detail.includes('@') && !audit.detail.includes('FaithShield'), 'counts only');
  const d2 = db(); const r2 = ready(d2, 2);
  const un = await r2.D.runSocial(d2, 2, { env: ON, now: MON,
    draftFn: async () => ({ text: 'FaithShield AI, $8.99/mo.', usage: null, ai_model: 'grok-test' }) });
  assert.equal(un.metered, false);
  const run2 = d2.prepare('SELECT * FROM automation_social_runs WHERE tenant_id=2').get();
  assert.equal(run2.metered, 0); assert.equal(run2.ai_model, 'grok-test');
  // metered spend already at cap today (collection lane) blocks social
  const d3 = db(); const r3 = ready(d3, 2);
  const day = require('../src/lib/agents/collectorStep3').pacificDay(MON).day;
  const ins = d3.prepare("INSERT INTO automation_instructions(tenant_id,words,status,confirmed_at,job_json) VALUES(2,'x','active','now','{}')").run();
  d3.prepare('INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,ai_cost_cents,metered) VALUES(2,?,?,500,1)')
    .run(ins.lastInsertRowid, day);
  let called = 0;
  const blocked = await r3.D.runSocial(d3, 2, { env: ON, now: MON,
    draftFn: async () => { called++; return goodDraft(); } });
  assert.equal(blocked.reason, 'spend_cap_reached'); assert.equal(called, 0);
});

test('tenant isolation: A drafts/settings never touch B', async () => {
  const d = db(); const a = ready(d, 2); ready(d, 3);
  await a.D.runSocial(d, 2, { env: ON, now: MON, draftFn: goodDraft });
  assert.equal(a.D.listDrafts(d, 3).length, 0);
  assert.equal(a.D.status(d, 3, ON, MON).waiting, 0);
  a.D.saveProgram(d, 2, 'armor_bearer');
  assert.equal(a.D.preferences(d, 3).program, 'faithshield_ai');
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_social_drafts WHERE tenant_id=3').get().n, 0);
});

test('v2: Manna programs state NO price until pricing package; FaithShield $8.99 ok', async () => {
  const D = require('../src/lib/agents/socialDraftsStep5');
  for (const k of ['manna_starter', 'manna_heavy10', 'manna_heavy30']) {
    assert.equal(D.PROGRAMS[k].price_label, null, k);
    const p = D.buildPrompt(D.PROGRAMS[k], 'x', {});
    assert.match(p.user, /Do not state any price\./);
    assert.ok(!/\$\d/.test(p.user), k + ' prompt carries no price');
    // any Manna price in a draft, sale or regular, is gated
    for (const amt of ['$29.99/mo', '$49.99/mo', '$69.99/mo', '$99/mo', '$129.99/mo', '$189/mo']) {
      assert.deepEqual(D.validateDraft('Manna is ' + amt + '.', D.PROGRAMS[k]),
        { ok: false, reason: 'invented_price' }, k + ' ' + amt);
    }
    assert.equal(D.validateDraft('Manna helps you collect and follow up.', D.PROGRAMS[k]).ok, true);
  }
  assert.equal(D.PROGRAMS.faithshield_ai.price_label, '$8.99/mo');
  assert.equal(D.validateDraft('FaithShield AI is $8.99/mo.', D.PROGRAMS.faithshield_ai).ok, true);
  // status surface also shows no Manna price
  const d = db(); const { D: D2 } = ready(d, 2);
  const progs = Object.fromEntries(D2.status(d, 2, ON, MON).programs.map(x => [x.key, x.price_label]));
  assert.deepEqual([progs.manna_starter, progs.manna_heavy10, progs.manna_heavy30], [null, null, null]);
  assert.equal(progs.faithshield_ai, '$8.99/mo');
  // a Manna draft run quoting the old sale price pools nothing
  const r2 = ready(d, 3);
  r2.D.saveProgram(d, 3, 'manna_heavy30');
  r2.S.savePreferences(d, 3, { frequency: '6/day' });
  const out = await r2.D.runSocial(d, 3, { env: ON, now: MON,
    draftFn: async () => ({ text: 'Manna Heavy 30 is $129.99/mo.', usage: null }) });
  assert.equal(out.drafted, 0); assert.equal(out.gated.invented_price, 6);
});

test('v2: banned claims gate as invented_claim, every listed phrase', async () => {
  const D = require('../src/lib/agents/socialDraftsStep5');
  const banned = [
    'Start free today', 'We guarantee it', 'Guaranteed to work',
    'Unlimited contacts', 'The best tool for churches', 'The #1 choice',
    'Proven results for ministries', 'Risk-free to try', 'Risk free to try',
    'A cure for empty pews', 'Earn while you share', 'Earnings every month',
    'Passive income for pastors', 'Get rich with outreach',
    'Limited time offer', 'Your list doubled', 'Extra income on the side',
  ];
  for (const text of banned) {
    assert.deepEqual(D.validateDraft(text + '.', D.PROGRAMS.faithshield_ai),
      { ok: false, reason: 'invented_claim' }, text);
  }
  // not the banned words: pass
  for (const text of ['Freedom to pray and read.', 'FaithShield AI is $8.99/mo.',
    'A quiet place to read Scripture each morning.']) {
    assert.equal(D.validateDraft(text, D.PROGRAMS.faithshield_ai).ok, true, text);
  }
  // run-level: banned drafts counted gated, never pooled
  const d = db(); const { S, D: D2 } = ready(d, 3);
  S.savePreferences(d, 3, { frequency: '6/day' });
  const texts = ['Free for every church!', 'The best prayer app, #1!',
    'FaithShield AI is $8.99/mo.', 'Earn passive income!',
    'Limited time: guaranteed!', 'FaithShield AI. Pray, read, rest.'];
  let i = 0;
  const r = await D2.runSocial(d, 3, { env: ON, now: MON,
    draftFn: async () => ({ text: texts[i++], usage: null, ai_model: 'test' }) });
  assert.equal(r.drafted, 2);
  assert.equal(r.gated.invented_claim, 4);
  const bodies = D2.listDrafts(d, 3).map(x => x.body).join(' ');
  assert.ok(!/free|best|earn|guaranteed/i.test(bodies), 'no banned draft pooled');
});

test('v3: bare domains, get-rich/No. 1, and normalization evasion gate; ordinary prose passes', async () => {
  const D = require('../src/lib/agents/socialDraftsStep5');
  const F = D.PROGRAMS.faithshield_ai;
  // Gap 1: bare domains gate as invented_link (Claude red team 3)
  for (const text of [
    'Visit example.com today.', 'Visit www.example.com today.',
    'Visit blog.example.co.uk today.', 'Go to faith.tech now.',
    'Go to example . com now.', 'Go to example. com now.',
    'Go to example dot com now.', 'Mail us at help@example.com.',
    'Visit example.museum today.',
  ]) {
    assert.deepEqual(D.validateDraft(text, F),
      { ok: false, reason: 'invented_link' }, text);
  }
  // Gap 2: hyphenated / numbered claims gate as invented_claim
  for (const text of [
    'Get-rich quick with outreach.', 'The No. 1 choice for churches.',
    'The number one choice.', 'The no 1 choice.',
    'The number 1 choice.', 'The # 1 choice.',
    'A get\u2011rich scheme.', 'Numberone choice for pastors.',
  ]) {
    assert.deepEqual(D.validateDraft(text, F),
      { ok: false, reason: 'invented_claim' }, text);
  }
  // Gap 3: normalization, spacing / zero-width / look-alike /
  // fullwidth / accent evasion cannot slip past either check
  for (const text of [
    'Start f r e e today.', 'G e t  r i c h with outreach.',
    'G u a r a n t e e d to work.', 'E a r n while you share.',
    'f.r.e.e for every church', 'f-r-e-e for every church',
    'Start fr\u200Bee today.', // zero-width inside free
    'Start fr\u0435e today.', // Cyrillic e
    'Start fr\u00E9e today.', // accented e
    'Start \uFF46\uFF52\uFF45\uFF45 today.', // fullwidth free
  ]) {
    assert.deepEqual(D.validateDraft(text, F),
      { ok: false, reason: 'invented_claim' }, text);
  }
  for (const text of [
    'Go to e x a m p l e . c o m now.', 'Go to example.c o m now.',
    'Go to ex\u0430mple.com now.', // Cyrillic a in the domain
    'Go to exam\u200Bple.com now.', // zero-width in the domain
  ]) {
    assert.deepEqual(D.validateDraft(text, F),
      { ok: false, reason: 'invented_link' }, text);
  }
  // Normalization also reaches price/percent: fullwidth proven
  // price still kept, fullwidth Manna price still gated (no price)
  assert.equal(D.validateDraft('FaithShield AI is \uFF048\uFF0E99/mo.', F).ok, true);
  assert.deepEqual(
    D.validateDraft('Manna is \uFF0429.99/mo.', D.PROGRAMS.manna_heavy30),
    { ok: false, reason: 'invented_price' });
  assert.deepEqual(D.validateDraft('Save 5 0 % today.', F),
    { ok: false, reason: 'invented_percent' });
  // False positives: ordinary prose, decimals, abbreviations pass
  for (const text of [
    'Freedom to pray and read.', 'FaithShield AI is $8.99/mo.',
    'A quiet place to read Scripture each morning.',
    'Share the word. Life changes when you pray.',
    'It takes about 2.5 minutes, e.g. before breakfast.',
    'Version 1.2 of the plan, Dr. Smith said, works well.',
    'I am a pastor and I read every day.',
    'The dot com era changed outreach.',
    'Psalm 23, verse 1, brings comfort.',
    'No one is turned away from prayer.',
    'We meet at 9.30 in the morning.',
    'Bestow kindness on your neighbors.',
    'Made in the U.S.A. with care.',
    'St. Paul wrote to the church.',
    'About approx. 5 people came.',
    'Come. In the morning we read.',
  ]) {
    assert.equal(D.validateDraft(text, F).ok, true, text);
  }
  // Run-level: evasive drafts counted gated, never pooled
  const d = db(); const { S, D: D2 } = ready(d, 3);
  S.savePreferences(d, 3, { frequency: '6/day' });
  const texts = ['Visit example.com!', 'Get-rich, No. 1!',
    'Start f r e e today!', 'FaithShield AI is $8.99/mo.',
    'The number one prayer app!', 'FaithShield AI. Pray, read, rest.'];
  let i = 0;
  const r = await D2.runSocial(d, 3, { env: ON, now: MON,
    draftFn: async () => ({ text: texts[i++], usage: null, ai_model: 'test' }) });
  assert.equal(r.drafted, 2);
  assert.equal(r.gated.invented_link, 1);
  assert.equal(r.gated.invented_claim, 3);
  const bodies = D2.listDrafts(d, 3).map(x => x.body).join(' ');
  assert.ok(!/example\.com|get-rich|f r e e|number one/i.test(bodies),
    'no evasive draft pooled');
});

test('real CSRF middleware + real router on social routes; buttons wired, no confirm()', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const { db: liveDb } = require('../src/db');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql', '058_social_drafts_step5.sql', '060_open_all_customers_step7.sql',
    '061_social_metering.sql']) {
    liveDb.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tenant = { id: +(req.get('x-test-tenant') || 1) }; next(); });
  app.use('/api/agents/automation', csrfCheck, require('../src/routes/automationStepA'));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  const BROKEN = { 'Content-Type': 'application/json' };
  try {
    for (const [method, url] of [['POST', '/social/run'], ['POST', '/social/first-run-ok'], ['PUT', '/social/program']]) {
      const r = await fetch(base + '/api/agents/automation' + url, { method, headers: BROKEN, body: '{}' });
      assert.equal(r.status, 403, url); assert.equal((await r.json()).error, 'csrf_check_failed');
    }
    let r = await fetch(base + '/api/agents/automation/social/program',
      { method: 'PUT', headers: SCREEN, body: JSON.stringify({ program: 'faithshield_ai' }) });
    assert.equal(r.status, 200); assert.equal((await r.json()).preferences.program, 'faithshield_ai');
    r = await fetch(base + '/api/agents/automation/social/run', { method: 'POST', headers: SCREEN, body: '{}' });
    assert.equal(r.status, 409); assert.equal((await r.json()).reason, 'kill_switch_off');
    r = await fetch(base + '/api/agents/automation/social/status');
    const st = await r.json(); assert.equal(st.switches.social, false);
    assert.equal(st.note, 'Drafts only. Nothing posts.');
    r = await fetch(base + '/api/agents/automation/social/run',
      { method: 'POST', headers: { ...SCREEN, 'x-test-tenant': '2' }, body: '{}' });
    // Step 7: customer tenant serves itself; switches OFF still stop it.
    assert.equal(r.status, 409); assert.equal((await r.json()).reason, 'kill_switch_off');
  } finally { srv.close(); }
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!s.includes('confirm('));
  for (const id of ['social-run', 'social-first-run-ok', 'social-program-save']) {
    assert.ok(s.includes('id="' + id + '"'), id);
    assert.ok(s.includes("getElementById('" + id + "')"), id + ' handler');
  }
  assert.ok(s.includes("send('PUT','/api/agents/automation/social/program'"));
  assert.ok(s.includes("send('POST','/api/agents/automation/social/first-run-ok'"));
  assert.ok(s.includes("fetch('/api/agents/automation/social/run',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'}"));
  assert.ok(s.includes('nothing posts'));
});
