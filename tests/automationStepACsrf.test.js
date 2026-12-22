'use strict';
// Browser-equivalent CSRF flow for the Decisions screen (fix for live
// csrf_check_failed on Add, Dec 21 2026). Real csrfCheck middleware +
// real automation router over HTTP, headers exactly as the screen sends.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-csrf-')), 'test.db');
delete process.env.MANNA_AUTOMATION; // kill switch OFF

const express = require('express');
const { csrfCheck } = require('../src/middleware/csrf');
const { db } = require('../src/db');
db.exec(fs.readFileSync(path.join(__dirname, '../migrations/053_automation_step_a.sql'), 'utf8'));

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.tenant = { id: +(req.get('x-test-tenant') || 1) }; next(); });
app.use('/api/agents/automation', csrfCheck, require('../src/routes/automationStepA'));

let server, base;
before(async () => { await new Promise(r => { server = app.listen(0, r); }); base = 'http://127.0.0.1:' + server.address().port; });
after(() => server.close());

// Headers exactly as decisions-screen.js send() builds them after the fix.
const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
// Headers as the broken live screen sent them (no X-Requested-With).
const BROKEN = { 'Content-Type': 'application/json' };

async function call(method, url, headers, body, tenant) {
  const h = { ...headers }; if (tenant) h['x-test-tenant'] = String(tenant);
  const r = await fetch(base + url, { method, headers: h, body: JSON.stringify(body || {}) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

test('screen source sends X-Requested-With on every mutation (shared send)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/js/decisions-screen.js'), 'utf8');
  assert.match(src, /headers:\{'Content-Type':'application\/json','X-Requested-With':'XMLHttpRequest'\}/);
  // Add, Pause, Remove, Approve, Discard all go through the one send().
  for (const m of ["send('POST','/api/agents/automation/instructions'",
                   "send('PATCH','/api/agents/automation/instructions/'",
                   "send('POST','/api/agents/automation/pool/'"]) assert.ok(src.includes(m), m);
});

test('repro: broken headers get 403 csrf_check_failed on Add', async () => {
  const r = await call('POST', '/api/agents/automation/instructions', BROKEN, { words: 'collect influencers' });
  assert.equal(r.status, 403); assert.equal(r.json.error, 'csrf_check_failed');
});

test('Add with screen headers: 201, stored paused', async () => {
  const r = await call('POST', '/api/agents/automation/instructions', SCREEN, { words: 'collect influencers' });
  assert.equal(r.status, 201); assert.equal(r.json.instruction.status, 'paused');
  assert.equal(r.json.instruction.words, 'collect influencers');
});

test('Pause and Remove with screen headers work; broken headers refused', async () => {
  const add = await call('POST', '/api/agents/automation/instructions', SCREEN, { words: 'pause me' });
  const id = add.json.instruction.id;
  const bad = await call('PATCH', '/api/agents/automation/instructions/' + id, BROKEN, { status: 'paused' });
  assert.equal(bad.status, 403); assert.equal(bad.json.error, 'csrf_check_failed');
  const pause = await call('PATCH', '/api/agents/automation/instructions/' + id, SCREEN, { status: 'paused' });
  assert.equal(pause.status, 200); assert.equal(pause.json.instruction.status, 'paused');
  const remove = await call('PATCH', '/api/agents/automation/instructions/' + id, SCREEN, { status: 'removed' });
  assert.equal(remove.status, 200); assert.equal(remove.json.instruction.status, 'removed');
});

test('Approve/Discard reach the OFF gate (not CSRF) with screen headers, kill switch off', async () => {
  const add = await call('POST', '/api/agents/automation/instructions', SCREEN, { words: 'pool x' });
  const p = db.prepare("INSERT INTO automation_pool_items(tenant_id,instruction_id,found,vetted) VALUES(1,?,25,20)")
    .run(add.json.instruction.id);
  const bad = await call('POST', '/api/agents/automation/pool/' + p.lastInsertRowid + '/approve', BROKEN, {});
  assert.equal(bad.status, 403); assert.equal(bad.json.error, 'csrf_check_failed');
  for (const action of ['approve', 'discard']) {
    const r = await call('POST', '/api/agents/automation/pool/' + p.lastInsertRowid + '/' + action, SCREEN, {});
    assert.equal(r.status, 409); assert.equal(r.json.error, 'automation_off');
  }
  // Nothing executed: pool item still pooled.
  assert.equal(db.prepare('SELECT status FROM automation_pool_items WHERE id=?').get(p.lastInsertRowid).status, 'pooled');
});

test('Step 7: non-house tenant serves its OWN tenant, never house rows', async () => {
  const r = await call('POST', '/api/agents/automation/instructions', SCREEN, { words: 'tenant two words' }, 2);
  assert.equal(r.status, 201); assert.equal(r.json.instruction.tenant_id, 2);
  const lr = await fetch(base + '/api/agents/automation', { headers: { 'x-test-tenant': '2' } });
  const list = { status: lr.status, json: await lr.json() };
  assert.ok(list.json.instructions.every(i => i.tenant_id === 2));
  assert.ok(!JSON.stringify(list.json.instructions).includes('pool x'));
});
