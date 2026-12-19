'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer, client } = require('./helpers');
setupTestEnv();
const lib = require('../src/lib/contactImport');
let server, base, db;
before(async () => { ({ server, base } = await startServer()); ({ db } = require('../src/db')); });
after(async () => { server.close(); });
let seq = 100;
async function register() {
  seq += 1; const email = `cip-owner-${seq}@example.org`; const c = client(base);
  const r = await c.post('/api/auth/register', { companyName: 'Probe Co ' + seq, email, password: 'import-secret-pw-12' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const user = db.prepare('SELECT id, tenant_id FROM users WHERE email = ?').get(email);
  return { c, tenantId: user.tenant_id };
}
const body = (csv) => ({ csv, permission_attested: true, attestation_version: lib.ATTESTATION_VERSION });

test('probe: hidden seeded address vs made-up identical counts', async () => {
  const a = await register(); const b = await register();
  for (const t of [a.tenantId, b.tenantId]) {
    db.prepare(`INSERT INTO influencers (tenant_id, handle, platform, email, category, status, source, external_id)
      VALUES (?, 'Seeded', 'seed', 'hidden@example.org', 'pastor', 'unvetted', 'd2rm-arsenal', 'ext-1')`).run(t);
  }
  const ra = await a.c.post('/api/contact-import/commit', body('Email\nhidden@example.org\n'));
  const rb = await b.c.post('/api/contact-import/commit', body('Email\nmadeup@example.org\n'));
  assert.equal(ra.status, 200); assert.equal(rb.status, 200);
  assert.deepEqual(ra.json.counts, rb.json.counts);
  assert.equal(ra.json.counts.imported, 1);
  // own row shows normally, seeded row still gated/masked in list API
  const list = await a.c.get('/api/influencers?limit=500');
  const rows = list.json.influencers || list.json.rows || list.json.items || [];
  const own = rows.find(r => r.email === 'hidden@example.org');
  assert.ok(own, 'imported own contact visible with email');
});

test('own duplicate skipped on re-import', async () => {
  const a = await register();
  const csv = 'Email\nown@example.org\n';
  assert.equal((await a.c.post('/api/contact-import/commit', body(csv))).json.counts.imported, 1);
  const r2 = await a.c.post('/api/contact-import/commit', body(csv));
  assert.equal(r2.json.counts.imported, 0);
  assert.equal(r2.json.counts.skipped_existing, 1);
});

test('suppression: imported dead address never mailed by drip worker', async () => {
  const a = await register();
  db.prepare(`INSERT OR IGNORE INTO email_dead_list (email, reason, source) VALUES ('gone@example.org','bounce','test')`).run();
  const r = await a.c.post('/api/contact-import/commit', body('Email\ngone@example.org\n'));
  assert.equal(r.json.counts.imported, 1);
  const drip = db.prepare("INSERT INTO drip_campaigns (tenant_id, name, status) VALUES (?, 't', 'active')").run(a.tenantId);
  const dripId = Number(drip.lastInsertRowid);
  db.prepare(`INSERT INTO drip_steps (tenant_id, drip_id, step_order, template_key) VALUES (?, ?, 0, 'welcome')`).run(a.tenantId, dripId);
  const enr = db.prepare(`INSERT INTO drip_enrollments (tenant_id, drip_id, contact_email, next_send_at, status)
    VALUES (?, ?, 'gone@example.org', '2020-01-01T00:00:00Z', 'active')`).run(a.tenantId, dripId);
  const worker = require('../src/workers/dripWorker');
  const outcome = await worker.processItem({
    tenant_id: a.tenantId, drip_id: dripId, enrollment_id: Number(enr.lastInsertRowid),
    contact_email: 'gone@example.org', current_step: 0, template_key: 'welcome',
    send_attempts: 0, tenant_plan: 'starter', subscription_status: 'trialing', drip_name: 't',
  });
  assert.equal(outcome, 'skipped_dead_list');
  const sent = db.prepare("SELECT COUNT(*) AS n FROM drip_send_log WHERE enrollment_id = ? AND status = 'sent'").get(Number(enr.lastInsertRowid)).n;
  assert.equal(sent, 0);
});
