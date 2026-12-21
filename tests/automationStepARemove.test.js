'use strict';
// Remove live diagnosis Dec 21 2026: Add/Pause worked, Remove clicked 5x,
// row still listed paused. Cause: Remove (and Discard) were gated on native
// confirm(); a dismissed/unanswered dialog means the PATCH is never sent,
// silently. Fix: inline two-click arm, no native dialog.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'manna-remove-')), 'test.db');
delete process.env.MANNA_AUTOMATION;
const express = require('express');
const { csrfCheck } = require('../src/middleware/csrf');
const { db } = require('../src/db');
db.exec(fs.readFileSync(path.join(__dirname, '../migrations/053_automation_step_a.sql'), 'utf8'));
const app = express(); app.use(express.json());
app.use((req, res, next) => { req.tenant = { id: 1 }; next(); });
app.use('/api/agents/automation', csrfCheck, require('../src/routes/automationStepA'));
let server, base;
before(async () => { await new Promise(r => { server = app.listen(0, r); }); base = 'http://127.0.0.1:' + server.address().port; });
after(() => server.close());
const SCREEN = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: SCREEN, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
test('screen has no native confirm dialog; Remove/Discard are two-click armed', () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/js/decisions-screen.js'), 'utf8');
  assert.ok(!src.includes('confirm('), 'no confirm() anywhere');
  assert.match(src, /Sure\? Click again to remove/);
  assert.match(src, /Sure\? Click again to discard/);
  assert.match(src, /dataset\.armed/);
  assert.match(src, /status:'removed'/);
});
test('PATCH removed works and GET list then excludes the row', async () => {
  const add = await call('POST', '/api/agents/automation/instructions', { words: 'TEST-DELETE-ME collect influencers' });
  assert.equal(add.status, 201); assert.equal(add.json.instruction.status, 'paused');
  const id = add.json.instruction.id;
  let list = await call('GET', '/api/agents/automation');
  assert.equal(list.json.instructions.filter(i => i.id === id && i.status === 'paused').length, 1);
  const rm = await call('PATCH', '/api/agents/automation/instructions/' + id, { status: 'removed' });
  assert.equal(rm.status, 200); assert.equal(rm.json.instruction.status, 'removed');
  list = await call('GET', '/api/agents/automation');
  assert.equal(list.json.instructions.filter(i => i.id === id).length, 0, 'removed row not listed');
  assert.equal(db.prepare('SELECT status FROM automation_instructions WHERE id=?').get(id).status, 'removed');
});
