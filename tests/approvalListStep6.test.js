'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-approval-')), 'test.db');
delete process.env.MANNA_AUTOMATION;
function db() {
  const d = new DatabaseSync(':memory:');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql',
    '058_social_drafts_step5.sql', '059_approval_list_step6.sql']) {
    d.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  // scribe_drafts shape from migrations 023/025 (status draft/approved/dismissed)
  d.exec(`CREATE TABLE scribe_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL, draft_type TEXT NOT NULL, title TEXT NOT NULL,
    body TEXT, payload_json TEXT NOT NULL DEFAULT '{}',
    source TEXT NOT NULL DEFAULT 'scribe',
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  d.exec(`CREATE TABLE email_campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER, name TEXT, provider TEXT)`);
  return d;
}
const ON = { MANNA_AUTOMATION: '1' };
const MON = new Date('2026-12-21T20:00:00Z'); // Monday noon Pacific
function seed(d, t) {
  const L = require('../src/lib/agents/approvalListStep6');
  d.prepare("INSERT INTO automation_social_drafts(tenant_id,program,platform,body,run_day) VALUES(?,'faithshield_ai','instagram','FaithShield AI is $8.99/mo. Full draft body here.','2026-12-21')").run(t);
  d.prepare("INSERT INTO automation_social_drafts(tenant_id,program,platform,body,run_day) VALUES(?,'armor_bearer','x','Old carryover draft.','2026-12-18')").run(t);
  d.prepare("INSERT INTO scribe_drafts(tenant_id,draft_type,title,body,created_at) VALUES(?,'social_post','Post title','Full social post body.','2026-12-21T18:00:00Z')").run(t);
  d.prepare("INSERT INTO scribe_drafts(tenant_id,draft_type,title,body,payload_json,created_at) VALUES(?,'email_campaign','Email subject','Full email body, every word shown.',?,'2026-12-21T18:00:00Z')")
    .run(t, JSON.stringify({ recommendation: { draft: { recipients:
      ['pastor.jane@church.example.org', 'bob@ministry.example.net',
       'carol@school.example.edu', 'dan@extra.example.com'] } } }));
  d.prepare("INSERT INTO scribe_drafts(tenant_id,draft_type,title,body) VALUES(?,'video_brief','Brief','Not on this list.')").run(t);
  L.queueEmail(d, t, { subject: 'Automation email', body: 'Automation email full body.',
    recipients: ['alice@alpha.example.com', 'ben@beta.example.org',
      'cyd@gamma.example.net', 'dee@delta.example.edu', 'eli@eps.example.com'],
    recipient_count: 42, run_day: '2026-12-21' });
  return L;
}

test('one daily list: drafts + posts + emails full, counts, carryover, video briefs excluded', () => {
  const d = db(); const L = seed(d, 1);
  const out = L.list(d, 1, MON, { viewer: { role: 'owner', tenant_id: 1 } });
  assert.equal(out.day, '2026-12-21');
  assert.deepEqual(out.counts, { social_draft: 2, social_post: 1, email: 2, total: 5, today: 4, carryover: 1 });
  const bodies = out.items.map(i => i.body).join('|');
  for (const full of ['Full draft body here.', 'Full social post body.',
    'Full email body, every word shown.', 'Automation email full body.']) {
    assert.ok(bodies.includes(full), full);
  }
  assert.ok(!bodies.includes('Not on this list.'));
  const em = out.items.find(i => i.kind === 'email' && i.source === 'automation');
  assert.equal(em.recipient_count, 5); assert.equal(em.title, 'Automation email');
  assert.deepEqual(em.recipient_sample_masked,
    ['a***@alpha.example.com', 'b***@beta.example.org', 'c***@gamma.example.net']);
  const sem = out.items.find(i => i.kind === 'email' && i.source === 'scribe');
  assert.equal(sem.recipient_count, 4);
  assert.deepEqual(sem.recipient_sample_masked,
    ['p***@church.example.org', 'b***@ministry.example.net', 'c***@school.example.edu']);
  for (const full of ['alice@', 'pastor.jane@', 'bob@ministry', 'dee@delta']) {
    assert.ok(!JSON.stringify(out).includes(full), 'full address leaked: ' + full);
  }
  assert.match(out.note, /Approving here queues it only/);
  assert.match(out.note, /does not put it in the Email tab/);
  assert.match(out.note, /automation lanes only/);
  assert.equal(sem.queued_only_note, L.QUEUED_ONLY_NOTE);
  // stored sample is masked only, full addresses never stored
  const stored = d.prepare('SELECT recipient_sample_masked FROM automation_email_drafts').get();
  assert.ok(!stored.recipient_sample_masked.includes('alice@'));
});

test('approve marks queued only, reject discards, already-decided and bad kind refused', () => {
  const d = db(); const L = seed(d, 1);
  const items = L.list(d, 1, MON).items;
  for (const it of items) {
    // master switch off: nothing executes, item stays pending
    assert.equal(L.decide(d, 1, it.kind, it.id, 'approve', { source: it.source, env: {} }).error, 'automation_off');
  }
  assert.equal(L.list(d, 1, MON).counts.total, 5);
  const draft = items.find(i => i.kind === 'social_draft' && !i.carryover);
  const ok = L.decide(d, 1, 'social_draft', draft.id, 'approve', { env: ON });
  assert.equal(ok.status, 'approved_queued'); assert.equal(ok.executed, false);
  assert.equal(d.prepare('SELECT status FROM automation_social_drafts WHERE id=?').get(draft.id).status, 'approved_queued');
  assert.equal(L.decide(d, 1, 'social_draft', draft.id, 'approve', { env: ON }).error, 'already_decided');
  const post = items.find(i => i.kind === 'social_post');
  assert.equal(L.decide(d, 1, 'social_post', post.id, 'reject', { env: ON }).status, 'discarded');
  assert.equal(d.prepare('SELECT status FROM scribe_drafts WHERE id=?').get(post.id).status, 'dismissed');
  const em = items.find(i => i.kind === 'email' && i.source === 'scribe');
  const emOk = L.decide(d, 1, 'email', em.id, 'approve', { source: 'scribe', env: ON });
  assert.equal(d.prepare('SELECT status FROM scribe_drafts WHERE id=?').get(em.id).status, 'approved');
  // queued only: no Email-tab campaign record, nothing executed
  assert.equal(emOk.executed, false); assert.equal(emOk.campaign_created, false);
  assert.equal(emOk.note, L.QUEUED_ONLY_NOTE);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM email_campaigns').get().n, 0);
  const em2 = items.find(i => i.kind === 'email' && i.source === 'automation');
  L.decide(d, 1, 'email', em2.id, 'approve', { env: ON });
  assert.equal(d.prepare('SELECT status FROM automation_email_drafts WHERE id=?').get(em2.id).status, 'approved_queued');
  assert.equal(L.decide(d, 1, 'video_brief', 1, 'approve', { env: ON }).error, 'not_found');
  assert.equal(L.decide(d, 1, 'email', 9999, 'approve', { env: ON }).error, 'not_found');
  assert.equal(L.decide(d, 1, 'email', em2.id, 'send', { env: ON }).error, 'bad_action');
  // audit counts/ids only: no body, no subject, no address
  const audit = d.prepare('SELECT detail FROM automation_audit').all().map(r => r.detail || '').join('|');
  assert.ok(!audit.includes('Full') && !audit.includes('@') && !audit.includes('Automation email'));
  // no executor exists in the module: no mailer/platform/fetch imports
  const src = fs.readFileSync(path.join(root, 'src/lib/agents/approvalListStep6.js'), 'utf8');
  for (const banned of ["require('../mailer')", "require('../sesWire')",
    'socialConnect', 'fetch(', 'sendMail', 'postingLog',
    "require('../scribeCarry')", 'createEmailCampaign(', 'carryApprovedDraft(']) {
    assert.ok(!src.includes(banned), banned + ' must not be wired');
  }
});

test('edit while pending; social edit re-runs claim check; decided items locked', () => {
  const d = db(); const L = seed(d, 1);
  const items = L.list(d, 1, MON).items;
  const draft = items.find(i => i.kind === 'social_draft' && !i.carryover);
  assert.equal(L.edit(d, 1, 'social_draft', draft.id,
    { body: 'Now only $1.99/mo, 50% off!' }, { env: ON }).error, 'claim_check_failed');
  assert.equal(d.prepare('SELECT body FROM automation_social_drafts WHERE id=?').get(draft.id).body,
    'FaithShield AI is $8.99/mo. Full draft body here.');
  assert.equal(L.edit(d, 1, 'social_draft', draft.id,
    { body: 'FaithShield AI, $8.99/mo, in my own words.' }, { env: ON }).ok, true);
  const row = d.prepare('SELECT body,edited FROM automation_social_drafts WHERE id=?').get(draft.id);
  assert.equal(row.edited, 1); assert.match(row.body, /my own words/);
  const em = items.find(i => i.kind === 'email' && i.source === 'automation');
  L.edit(d, 1, 'email', em.id, { title: 'New subject', body: 'New full body.' }, { env: ON });
  const er = d.prepare('SELECT subject,body,edited FROM automation_email_drafts WHERE id=?').get(em.id);
  assert.equal(er.subject, 'New subject'); assert.equal(er.body, 'New full body.'); assert.equal(er.edited, 1);
  assert.equal(L.edit(d, 1, 'email', em.id, { body: 'x' }, { env: {} }).error, 'automation_off');
  L.decide(d, 1, 'email', em.id, 'approve', { env: ON });
  assert.equal(L.edit(d, 1, 'email', em.id, { body: 'too late' }, { env: ON }).error, 'already_decided');
});

test('tenant isolation: B sees none of A, cannot decide or edit A items', () => {
  const d = db(); const L = seed(d, 1); seed(d, 2);
  assert.equal(L.list(d, 2, MON).counts.total, 5);
  const aItems = L.list(d, 1, MON).items;
  // same numeric ids exist for B in scribe/social tables only by luck of
  // seeding; use a fresh A-only item to prove the tenant scope
  const only = L.queueEmail(d, 1, { subject: 'A only', body: 'A only body.', recipient_count: 1 });
  assert.equal(L.decide(d, 2, 'email', only.id, 'approve', { env: ON }).error, 'not_found');
  assert.equal(L.edit(d, 2, 'email', only.id, { body: 'hijack' }, { env: ON }).error, 'not_found');
  assert.ok(!JSON.stringify(L.list(d, 2, MON)).includes('A only'));
  assert.equal(d.prepare('SELECT status FROM automation_email_drafts WHERE id=?').get(only.id).status, 'pooled');
  assert.ok(aItems.length === 5);
});

test('real CSRF middleware + real router on approval routes; buttons wired, no confirm()', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const { db: liveDb } = require('../src/db');
  for (const m of ['053_automation_step_a.sql', '054_scribe_front_door.sql',
    '055_collector_step3.sql', '057_enrichment_step4.sql',
    '058_social_drafts_step5.sql', '059_approval_list_step6.sql']) {
    liveDb.exec(fs.readFileSync(path.join(root, 'migrations', m), 'utf8'));
  }
  try {
    liveDb.exec(`CREATE TABLE IF NOT EXISTS scribe_drafts(id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL, draft_type TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'scribe',
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
  } catch (e) { /* real table already migrated in this tree */ }
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tenant = { id: +(req.get('x-test-tenant') || 1) }; next(); });
  app.use('/api/agents/automation', csrfCheck, require('../src/routes/automationStepA'));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  const BROKEN = { 'Content-Type': 'application/json' };
  try {
    let r = await fetch(base + '/api/agents/automation/approval/social_draft/1/approve',
      { method: 'POST', headers: BROKEN, body: '{}' });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'csrf_check_failed');
    r = await fetch(base + '/api/agents/automation/approval/email/1',
      { method: 'PUT', headers: BROKEN, body: '{}' });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'csrf_check_failed');
    r = await fetch(base + '/api/agents/automation/approval/list');
    assert.equal(r.status, 200);
    const out = await r.json(); assert.equal(out.ok, true); assert.ok(out.counts);
    for (const it of out.items) {
      assert.ok(!it.recipient_sample_masked || it.recipient_sample_masked.length === 0,
        'anonymous route call must not receive a recipient sample');
    }
    r = await fetch(base + '/api/agents/automation/approval/social_draft/1/approve',
      { method: 'POST', headers: SCREEN, body: '{}' });
    assert.equal(r.status, 409); // master switch OFF in this process
    assert.equal((await r.json()).error, 'automation_off');
    r = await fetch(base + '/api/agents/automation/approval/list',
      { headers: { 'x-test-tenant': '2' } });
    // Step 7: customer tenant gets its OWN list (empty here), not house rows.
    assert.equal(r.status, 200); assert.equal((await r.json()).counts.total, 0);
  } finally { srv.close(); }
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!s.includes('confirm('));
  for (const marker of ['approval-list', 'approval-counts', 'data-ap-approve',
    'data-ap-reject', 'data-ap-save', 'nothing sends or posts',
    'Approving here queues it only',
    'does not put it in the Email tab',
    'automation lanes only', 'recipient_sample_masked', 'addresses masked']) {
    assert.ok(s.includes(marker), marker);
  }
  assert.ok(s.includes("send('POST','/api/agents/automation/approval/'+x.kind+'/'+x.id+'/approve'"));
  assert.ok(s.includes("send('PUT','/api/agents/automation/approval/'+x.kind+'/'+x.id"));
});

test('masked sample: format, cap, owner-only, other tenant and anonymous refused', () => {
  const d = db(); const L = seed(d, 1); seed(d, 2);
  assert.equal(L.maskAddress('Jane.Doe@Church.Example.ORG'), 'j***@church.example.org');
  assert.equal(L.maskAddress('not-an-address'), null);
  assert.equal(L.maskAddress(''), null);
  assert.equal(L.maskSample(['a@x.example.com','b@y.example.com','c@z.example.com','d@w.example.com']).length, 3);
  assert.equal(L.SAMPLE_CAP, 3);
  const sampleOf = (out) => out.items.filter(i => i.kind === 'email')
    .map(i => i.recipient_sample_masked);
  // owner and admin of the tenant see the sample
  for (const role of ['owner', 'admin']) {
    const out = L.list(d, 1, MON, { viewer: { role, tenant_id: 1 } });
    assert.ok(sampleOf(out).every(s => s.length === 3), role);
    assert.ok(!JSON.stringify(out).includes('alice@'));
  }
  // viewer role, anonymous (no viewer), and another tenant's owner: no sample
  for (const viewer of [{ role: 'viewer', tenant_id: 1 }, null, undefined,
                        { role: 'owner', tenant_id: 2 }]) {
    const out = L.list(d, 1, MON, { viewer });
    assert.ok(sampleOf(out).every(s => s.length === 0), JSON.stringify(viewer));
    assert.ok(!JSON.stringify(out).includes('@alpha'), 'no sample domains leak');
  }
  // tenant B owner sees B's sample, never A's items
  const bOut = L.list(d, 2, MON, { viewer: { role: 'owner', tenant_id: 2 } });
  assert.equal(bOut.counts.total, 5);
  assert.ok(sampleOf(bOut).every(s => s.length === 3));
});
