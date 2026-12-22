'use strict';
// Metering prep 2026-12-22: real token usage, priced cost only
// from config with a source, unknown cost never $0, cap binds
// mid-run, call-count limit binds when cost is unknown, tenant
// isolation, Step 5 gates intact. Fake model only, no AI calls.
process.env.SPARK_API_KEY = 'test-key-not-real';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-meter-')), 'test.db');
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
  d.exec("INSERT INTO tenants VALUES(1,'starter'),(2,'heavy10'),(3,'heavy30'),(6,'heavy30')");
  return d;
}
const ON = { MANNA_AUTOMATION: '1', MANNA_AUTO_SOCIAL: '1' };
const PRICED = { ...ON,
  MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
  MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000',
  MANNA_AI_PRICE_SOURCE: 'test price sheet 2026-12-22' };
const MON = new Date('2026-12-21T20:00:00Z');
function ready(d, tenant, cap) {
  const S = require('../src/lib/agents/scribeFrontDoor');
  const C = require('../src/lib/agents/collectorStep3');
  const D = require('../src/lib/agents/socialDraftsStep5');
  S.savePreferences(d, tenant, { platforms: 'instagram', tone: 'warm',
    frequency: '6/day', time_of_day: '9am' });
  D.saveProgram(d, tenant, 'faithshield_ai');
  C.updateSettings(d, tenant, { ai_spend_cap_cents: cap });
  D.firstRunOk(d, tenant, 'owner');
  require('../src/lib/agents/tenantAgentsStep7').setEnabled(d, tenant, true, 'owner');
  return { S, C, D };
}
const fake = (tokensIn, tokensOut) => async () => ({
  text: 'FaithShield AI is $8.99/mo. A quiet place to pray and read.',
  usage: { tokens_in: tokensIn, tokens_out: tokensOut, ai_model: 'fake-model' },
  ai_model: 'fake-model' });

test('tokens recorded, no price config = cost unknown, never $0', async () => {
  const d = db(); const { D } = ready(d, 3, 500);
  const r = await D.runSocial(d, 3, { env: ON, now: MON, draftFn: fake(1000, 200) });
  assert.equal(r.ran, true); assert.equal(r.calls, 6);
  assert.equal(r.metered, true); assert.equal(r.cost_known, false);
  assert.equal(r.ai_cost_cents, null);
  assert.equal(r.tokens_in, 6000); assert.equal(r.tokens_out, 1200);
  const run = d.prepare('SELECT * FROM automation_social_runs WHERE tenant_id=3').get();
  assert.equal(run.calls, 6); assert.equal(run.cost_known, 0);
  assert.equal(run.ai_model, 'fake-model');
  const audit = d.prepare("SELECT detail FROM automation_audit WHERE action='social_daily'").get();
  assert.match(audit.detail, /ai_cents=unknown/);
  assert.ok(!audit.detail.includes('@') && !audit.detail.includes('FaithShield'));
  const st = D.status(d, 3, ON, MON);
  assert.equal(st.price_configured, false);
  assert.match(st.metering_label, /cost unknown \(not \$0\)/);
  assert.equal(st.today_metering.calls, 6);
});

test('priced config: real cents, cap stops calls mid-run at cap', async () => {
  const d = db(); const { D } = ready(d, 3, 500);
  // 100k in @1000c/1M = 100c, 75k out @2000c/1M = 150c: 250c/call.
  let calls = 0;
  const fn = async () => { calls++; return fake(100000, 75000)(); };
  const r = await D.runSocial(d, 3, { env: PRICED, now: MON, draftFn: fn });
  assert.equal(calls, 2, 'no third call once spend reaches the 500c cap');
  assert.equal(r.calls, 2); assert.equal(r.drafted, 2);
  assert.equal(r.cost_known, true); assert.equal(r.ai_cost_cents, 500);
  assert.equal(r.gated.spend_cap_reached, 1);
  const run = d.prepare('SELECT * FROM automation_social_runs WHERE tenant_id=3').get();
  assert.equal(run.cost_known, 1); assert.equal(run.ai_cost_cents, 500);
  assert.match(D.status(d, 3, PRICED, MON).metering_label, /500 cents/);
  // price without a source is not a price
  const M = require('../src/lib/agents/aiMetering');
  assert.equal(M.priceConfig({ MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1',
    MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '1' }), null);
  assert.equal(M.normalizeUsage({ usage: { tokens_in: 10, tokens_out: 10 } },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '1' }).cost_known, false);
  // priced call never rounds to $0
  assert.equal(M.normalizeUsage({ usage: { tokens_in: 10, tokens_out: 10 } },
    PRICED).ai_cost_cents, 1);
});

test('call-count limit binds when cost unknown; house same rules', async () => {
  const d = db(); const { D } = ready(d, 2, 100000);
  let calls = 0;
  const r = await D.runSocial(d, 2, { env: ON, now: MON,
    draftFn: async () => { calls++; return fake(10, 10)(); } });
  assert.equal(calls, 3, 'Heavy10 hard limit 3/day');
  assert.equal(r.cost_known, false);
  const dh = db(); const rh = ready(dh, 1, 100000);
  const house = await rh.D.runSocial(dh, 1, { env: ON, now: MON, draftFn: fake(10, 10) });
  assert.equal(house.calls, 6, 'house Heavy30 limit, metered the same');
  assert.equal(house.cost_known, false);
});

test('tenant isolation: A spend and cap never touch B', async () => {
  const d = db(); const a = ready(d, 3, 500); const b = ready(d, 6, 500);
  const fn = fake(100000, 75000); // 250c/call priced
  const ra = await a.D.runSocial(d, 3, { env: PRICED, now: MON, draftFn: fn });
  assert.equal(ra.ai_cost_cents, 500);
  const rb = await b.D.runSocial(d, 6, { env: PRICED, now: MON, draftFn: fn });
  assert.equal(rb.ran, true); assert.equal(rb.calls, 2);
  assert.equal(b.D.status(d, 6, PRICED, MON).today_metering.ai_cost_cents, 500);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_social_runs WHERE tenant_id=6').get().n, 1);
});

test('gates intact and usage still recorded for gated drafts', async () => {
  const d = db(); const { D } = ready(d, 3, 500);
  const r = await D.runSocial(d, 3, { env: PRICED, now: MON,
    draftFn: async () => ({ text: 'Get-rich free at example.com!',
      usage: { tokens_in: 1000, tokens_out: 100, ai_model: 'fake-model' } }) });
  assert.equal(r.drafted, 0);
  assert.equal(r.gated.invented_claim, 6);
  assert.equal(r.tokens_in, 6000, 'calls happened, usage recorded');
  assert.equal(r.cost_known, true);
});

test('sparkClient returns real usage; old contract unchanged', async () => {
  const spark = require('../src/lib/sparkClient');
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({
    model: 'grok-test-1',
    choices: [{ message: { content: 'A draft.' } }],
    usage: { prompt_tokens: 321, completion_tokens: 45 } }) });
  try {
    const r = await spark.chatCompletionWithUsage({ user: 'hi' });
    assert.equal(r.text, 'A draft.');
    assert.deepEqual(r.usage, { tokens_in: 321, tokens_out: 45 });
    assert.equal(r.ai_model, 'grok-test-1');
    assert.equal(await spark.chatCompletion({ user: 'hi' }), 'A draft.');
    global.fetch = async () => ({ ok: true, json: async () => ({
      choices: [{ message: { content: 'No usage here.' } }] }) });
    const r2 = await spark.chatCompletionWithUsage({ user: 'hi' });
    assert.equal(r2.usage, null, 'absent usage stays unmetered');
  } finally { global.fetch = realFetch; }
});

test('blank or junk price config = cost unknown, never half-priced', () => {
  const M = require('../src/lib/agents/aiMetering');
  const usage = { usage: { tokens_in: 100000, tokens_out: 75000 } };
  const src = 'test price sheet 2026-12-22';
  const bad = [
    // empty-string output with valid input and source (the v1 bug)
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '', MANNA_AI_PRICE_SOURCE: src },
    // empty-string input likewise
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '   ', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '  ',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '0',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '0', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '-5',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: 'junk', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000' },
    { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
      MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: '  ' },
  ];
  for (const env of bad) {
    assert.equal(M.priceConfig(env), null, JSON.stringify(env));
    const r = M.normalizeUsage(usage, env);
    assert.equal(r.cost_known, false, JSON.stringify(env));
    assert.equal(r.ai_cost_cents, null, JSON.stringify(env));
    assert.equal(r.metered, true, 'tokens still counted');
  }
  // both prices present, above zero, with source: priced, rounds up
  const good = { MANNA_AI_INPUT_CENTS_PER_1M_TOKENS: '1000',
    MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS: '2000', MANNA_AI_PRICE_SOURCE: src };
  assert.ok(M.priceConfig(good));
  assert.equal(M.normalizeUsage(usage, good).ai_cost_cents, 250);
  assert.equal(M.normalizeUsage({ usage: { tokens_in: 1, tokens_out: 1 } },
    good).ai_cost_cents, 1, 'priced call never rounds to $0');
});
