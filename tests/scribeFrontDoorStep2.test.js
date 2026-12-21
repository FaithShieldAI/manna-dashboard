'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'); const path = require('path');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
function db() {
  const d = new DatabaseSync(':memory:');
  d.exec(fs.readFileSync(path.join(root, 'migrations/053_automation_step_a.sql'), 'utf8'));
  d.exec(fs.readFileSync(path.join(root, 'migrations/054_scribe_front_door.sql'), 'utf8'));
  return d;
}
test('no collector job before yes; confirm still cannot run switches off', () => {
  const S = require('../src/lib/agents/scribeFrontDoor'); const d = db();
  const p = S.propose(d, 1, 'collect faith-based influencers, all sizes, youtube');
  assert.equal(p.started, false); assert.equal(p.instruction.status, 'paused');
  assert.equal(p.instruction.confirmed_at, null);
  assert.match(p.repeat, /faith-based/); assert.match(p.repeat, /Nothing starts until you say yes/);
  assert.match(p.repeat, /nobody is contacted/);
  assert.equal(S.canRun(d, 1, p.instruction, {}), false);
  const no = S.confirm(d, 1, p.instruction.id, false);
  assert.equal(no.instruction.status, 'paused'); assert.equal(S.canRun(d, 1, no.instruction, {}), false);
  const yes = S.confirm(d, 1, p.instruction.id, true);
  assert.equal(yes.instruction.status, 'active'); assert.ok(yes.instruction.confirmed_at);
  assert.equal(yes.started, false);
  assert.equal(S.canRun(d, 1, yes.instruction, {}), false); // kill switches OFF
  assert.equal(S.canRun(d, 1, yes.instruction, { MANNA_AUTOMATION: '1', MANNA_AUTO_COLLECT: '1' }), false); // spend cap null
});
test('preferences asked and remembered', () => {
  const S = require('../src/lib/agents/scribeFrontDoor'); const d = db();
  assert.deepEqual(S.getPreferences(d, 1).missing, ['platforms', 'tone', 'frequency', 'time_of_day']);
  const saved = S.savePreferences(d, 1, { platforms: 'youtube', tone: 'plain', frequency: '2 a week', time_of_day: 'morning' });
  assert.deepEqual(saved.missing, []); assert.equal(S.getPreferences(d, 1).tone, 'plain');
});
test('real CSRF middleware: propose/confirm/preferences need header', async () => {
  const { csrfCheck } = require('../src/middleware/csrf');
  const S = require('../src/lib/agents/scribeFrontDoor'); const d = db();
  const app = express(); app.use(express.json()); app.use(csrfCheck);
  app.post('/scribe/job', (req, res) => res.status(201).json({ ok: true, ...S.propose(d, 1, req.body.words) }));
  app.post('/scribe/job/:id/confirm', (req, res) => res.json({ ok: true, ...S.confirm(d, 1, +req.params.id, req.body.yes === true) }));
  app.put('/scribe/preferences', (req, res) => res.json({ ok: true, preferences: S.savePreferences(d, 1, req.body) }));
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  try {
    let r = await fetch(base + '/scribe/job', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words: 'collect influencers' }) });
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'csrf_check_failed');
    r = await fetch(base + '/scribe/job', { method: 'POST', headers: H, body: JSON.stringify({ words: 'collect faith-based influencers' }) });
    assert.equal(r.status, 201); const j = await r.json(); assert.equal(j.instruction.status, 'paused');
    r = await fetch(base + '/scribe/job/' + j.instruction.id + '/confirm', { method: 'POST', headers: H, body: JSON.stringify({ yes: true }) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/scribe/preferences', { method: 'PUT', headers: H, body: JSON.stringify({ tone: 'warm' }) });
    assert.equal(r.status, 200); assert.equal((await r.json()).preferences.tone, 'warm');
  } finally { srv.close(); }
});
test('every button screen adds has handler, no confirm()', () => {
  const s = fs.readFileSync(path.join(root, 'public/js/decisions-screen.js'), 'utf8');
  assert.ok(!s.includes('confirm('));
  for (const id of ['scribe-ask', 'scribe-yes', 'scribe-no', 'pref-save', 'dec-add']) {
    assert.ok(s.includes('id="' + id + '"'), id + ' button');
    assert.ok(s.includes("getElementById('" + id + "')"), id + ' handler lookup');
  }
  for (const a of ['data-pause', 'data-remove', 'data-approve', 'data-discard']) {
    assert.ok(s.includes("querySelectorAll('[" + a + "]')"), a + ' handler');
  }
  assert.ok(s.includes("'X-Requested-With':'XMLHttpRequest'"));
});
test('weak answers: setup account-specific, 3 ideas distinct, goal pct capped', () => {
  const A = require('../src/lib/assistant');
  const ctx = { email: { sent: 0, open_rate: 0, click_rate: 0 }, goals: [{ label: 'Users', current: 14934, goal: 11500, pct: 100 }],
    social: [], onboarding: { is_complete: false, next_step: { id: 'b', title: 'Connect socials' },
      steps: [{ id: 'a', title: 'Add site', done: true }, { id: 'b', title: 'Connect socials', done: false }] } };
  const setup = A.deterministicAnswer('what is missing in my account setup?', ctx);
  assert.match(setup.reply, /done: Add site/); assert.match(setup.reply, /Still missing: Connect socials/);
  const ideas = A.deterministicAnswer('give me 3 marketing ideas', ctx);
  assert.equal((ideas.reply.match(/^\d\. /gm) || []).length, 3);
  assert.ok(!/briefing/i.test(ideas.reply));
  const src = fs.readFileSync(path.join(root, 'src/lib/assistant.js'), 'utf8');
  assert.ok(src.includes('presentGoals(tdb)')); assert.ok(src.includes('Math.min(100, g.pct'));
});
test('actual Scribe reply text for goals: live and no-live-feed, never NaN/0%', () => {
  const A = require('../src/lib/assistant');
  const ctx = { email: { sent: 0, open_rate: 0, click_rate: 0 }, funnels: [], social: [],
    onboarding: { is_complete: true, steps: [] },
    goals: [
      { label: 'Newsletter subscribers', current: null, goal: 1000, pct: null, live_feed: false },
      { label: 'Users', current: 250, goal: 1000, pct: 25, live_feed: true },
    ] };
  const reply = A.insightReply('how are my goals doing?', ctx);
  assert.match(reply, /Newsletter subscribers: no live feed, target 1,000/);
  assert.match(reply, /Users: 250 \/ 1,000 \(25%\)/);
  assert.doesNotMatch(reply, /NaN/);
  assert.doesNotMatch(reply, /Newsletter subscribers[^\\n]*0%/);
  // buildContext mapping uses presentGoals current/goal, pct null off-feed
  const src = fs.readFileSync(path.join(root, 'src/lib/assistant.js'), 'utf8');
  assert.ok(src.includes('current: g.current, goal: g.goal'));
  assert.ok(!src.includes('current: g.current_value'));
  const sd = fs.readFileSync(path.join(root, 'src/lib/scribeData.js'), 'utf8');
  assert.ok(sd.includes('current: g.current, goal: g.goal'));
  assert.ok(!sd.includes('current: g.current_value'));
});
test('confirm refuses instruction with no job_json', () => {
  const S = require('../src/lib/agents/scribeFrontDoor'); const d = db();
  const r = d.prepare("INSERT INTO automation_instructions(tenant_id,words,status) VALUES(1,'collect influencers','paused')").run();
  const x = S.confirm(d, 1, Number(r.lastInsertRowid), true);
  assert.equal(x.error, 'no_job'); assert.equal(x.started, false);
  assert.equal(x.instruction.status, 'paused'); assert.equal(x.instruction.confirmed_at, null);
});
