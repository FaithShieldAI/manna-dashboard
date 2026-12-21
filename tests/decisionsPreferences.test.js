'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const path = require('path'); const vm = require('vm');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
function db() {
  const d = new DatabaseSync(':memory:');
  d.exec(fs.readFileSync(path.join(root, 'migrations/053_automation_step_a.sql'), 'utf8'));
  d.exec(fs.readFileSync(path.join(root, 'migrations/054_scribe_front_door.sql'), 'utf8'));
  return d;
}
test('real CSRF: save preferences then GET returns same values', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const S = require('../src/lib/agents/scribeFrontDoor'); const d = db();
  const app = express(); app.use(express.json()); app.use(csrfCheck);
  app.get('/scribe/preferences', (req, res) => res.json({ ok: true, preferences: S.getPreferences(d, 1) }));
  app.put('/scribe/preferences', (req, res) => res.json({ ok: true, preferences: S.savePreferences(d, 1, req.body || {}) }));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  const want = { platforms: 'youtube, instagram', tone: 'plain & warm', frequency: '2 a week', time_of_day: 'morning' };
  try {
    let r = await fetch(base + '/scribe/preferences', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(want) });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'csrf_check_failed');
    r = await fetch(base + '/scribe/preferences', { method: 'PUT', headers: H, body: JSON.stringify(want) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/scribe/preferences');
    assert.equal(r.status, 200);
    const p = (await r.json()).preferences;
    for (const k of Object.keys(want)) assert.equal(p[k], want[k], k);
    assert.deepEqual(p.missing, []);
  } finally { srv.close(); }
});
test('screen repopulates preference inputs from GET on load', async () => {
  const src = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!src.includes('confirm('));
  const els = {};
  const mk = () => ({ style: {}, value: '', textContent: '', innerHTML: '', dataset: {}, querySelectorAll: () => [] });
  const document = { getElementById: id => (els[id] = els[id] || mk()) };
  const calls = [];
  const fetchStub = url => {
    calls.push(url);
    const body = url.endsWith('/scribe/preferences')
      ? { ok: true, preferences: { platforms: 'youtube', tone: 'plain', frequency: '2 a week', time_of_day: 'morning', missing: [] } }
      : { ok: true, switches: { master: false }, settings: { daily_ceiling: 250, contact_type: 'none', weekdays_only: true }, instructions: [], pool: [] };
    return Promise.resolve({ json: () => Promise.resolve(body) });
  };
  vm.runInNewContext(src, { document, fetch: fetchStub, location: { reload() {} }, console });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(calls.includes('/api/agents/automation/scribe/preferences'), 'screen GETs preferences');
  assert.equal(els['pref-platforms'].value, 'youtube');
  assert.equal(els['pref-tone'].value, 'plain');
  assert.equal(els['pref-frequency'].value, '2 a week');
  assert.equal(els['pref-time'].value, 'morning'); // time_of_day -> pref-time
});
test('screen save sends exact field names route expects', () => {
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  for (const f of ['platforms:', 'tone:', 'frequency:', 'time_of_day:']) assert.ok(s.includes(f), f);
  assert.ok(s.includes("send('PUT','/api/agents/automation/scribe/preferences'"));
  assert.ok(s.includes("'X-Requested-With':'XMLHttpRequest'"));
});
