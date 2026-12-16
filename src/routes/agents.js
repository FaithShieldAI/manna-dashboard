'use strict';
/**
 * Agent Team routes (Phase 1, Michael's order 2026-12-15).
 * Mounted at /api/agents inside the authenticated api router, so session
 * auth, CSRF and the api limiter already apply.
 *
 * The morning read is Michael's: every route here is house-tenant only
 * (tenant_id = 1). Any other tenant gets 403 house_only. The payload
 * carries platform-wide signup and looker numbers, so it must never leak
 * across tenants.
 *
 *   GET   /api/agents/morning-read   today's compiled read (compiles on
 *                                    first read of the day if the worker
 *                                    has not, so first read is true)
 *   GET   /api/agents/health-lines   live health lines, computed now
 *   POST  /api/agents/compile        manual compile, for proof
 *   GET   /api/agents/decisions      decision list (open first)
 *   POST  /api/agents/decisions      add a decision { title, detail }
 *   PATCH /api/agents/decisions/:id  { status: 'done' | 'open' }
 *
 * Nothing here sends, publishes, deletes or changes a setting. The only
 * writes are the agent tables (migration 043).
 */

const express = require('express');
const { db } = require('../db');
const agents = require('../lib/agents/phase1');
const { requireRole } = require('../middleware/auth');

const router = express.Router();

function houseOnly(req, res, next) {
  if (!req.tenant || req.tenant.id !== agents.HOUSE_TENANT_ID) {
    return res.status(403).json({ ok: false, error: 'house_only' });
  }
  return next();
}
router.use(houseOnly);
// The read carries signup names and emails and the decision list is
// Michael's to close: owner/admin only, a house-tenant viewer is out.
router.use(requireRole('admin'));

router.get('/morning-read', (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const latest = agents.latestMorningRead(db, agents.HOUSE_TENANT_ID);
    // Serve today's read only while it is fresh (worker cycle is 15
    // minutes). An hours-old compile served as this morning's truth is
    // stale dressed as live; recompile instead.
    const ageMs = latest ? Date.now() - new Date(latest.compiled_at).getTime() : NaN;
    if (latest && latest.read_date === today && ageMs >= 0 && ageMs <= 20 * 60 * 1000) {
      return res.json({ ok: true, ...latest.payload });
    }
    // No read compiled yet today (worker off or first boot): compile now
    // so the first read of the morning is live and true, not yesterday's.
    const payload = agents.compileMorningRead(db, { tenantId: agents.HOUSE_TENANT_ID });
    return res.json({ ok: true, ...payload });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[agents/morning-read]', e);
    return res.status(500).json({ ok: false, error: 'compile_failed', detail: e.message });
  }
});

router.get('/health-lines', (req, res) => {
  try {
    const health = agents.healthSection(db, {
      now: new Date(), tenantId: agents.HOUSE_TENANT_ID,
    });
    return res.json({ ok: true, health, lines: health.lines });
  } catch (e) {
    // A health read that cannot read is itself the report: plain, no zeros.
    return res.json({
      ok: false,
      feed_down: true,
      error: e.message,
      lines: [`Feed down: health. The health numbers could not be read (${e.message}).`],
    });
  }
});

router.post('/compile', (req, res) => {
  try {
    const payload = agents.compileMorningRead(db, { tenantId: agents.HOUSE_TENANT_ID });
    return res.json({ ok: true, ...payload });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[agents/compile]', e);
    return res.status(500).json({ ok: false, error: 'compile_failed', detail: e.message });
  }
});

router.get('/decisions', (req, res) => {
  const rows = db.prepare(`
    SELECT id, title, detail, status, created_at, done_at FROM agent_decisions
    WHERE tenant_id = ? ORDER BY (status = 'done'), created_at ASC, id ASC
    LIMIT 200
  `).all(agents.HOUSE_TENANT_ID);
  return res.json({ ok: true, decisions: rows });
});

router.post('/decisions', (req, res) => {
  try {
    const { title, detail } = req.body || {};
    const decision = agents.addDecision(db, agents.HOUSE_TENANT_ID, title, detail);
    return res.status(201).json({ ok: true, decision });
  } catch (e) {
    if (e.code === 'bad_title') {
      return res.status(400).json({ ok: false, error: 'bad_title', detail: e.message });
    }
    // eslint-disable-next-line no-console
    console.error('[agents/decisions]', e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.patch('/decisions/:id', (req, res) => {
  try {
    if (!/^\d{1,15}$/.test(req.params.id)) {
      return res.status(400).json({ ok: false, error: 'bad_id' });
    }
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'bad_id' });
    }
    const status = (req.body || {}).status;
    const decision = agents.setDecisionStatus(
      db, agents.HOUSE_TENANT_ID, id, status, new Date());
    if (!decision) return res.status(404).json({ ok: false, error: 'not_found' });
    return res.json({ ok: true, decision });
  } catch (e) {
    if (e.code === 'bad_status') {
      return res.status(400).json({ ok: false, error: 'bad_status', detail: e.message });
    }
    // eslint-disable-next-line no-console
    console.error('[agents/decisions]', e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

module.exports = router;
