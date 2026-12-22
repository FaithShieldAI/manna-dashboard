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
 *   POST  /api/agents/neon-refresh   refresh the FaithShield user
 *                                    counts snapshot from Neon now
 *                                    (counts only, house owner/admin)
 *   GET   /api/agents/decisions      decision list (open first)
 *   POST  /api/agents/decisions      add a decision { title, detail }
 *   PATCH /api/agents/decisions/:id  { status: 'done' | 'open' }
 *   GET   /api/agents/ses-queue      SES wire queue counts (migration 045)
 *   GET   /api/agents/ses-dead-list  dead-list counts by reason
 *   GET   /api/agents/faithshield-users
 *                                    FaithShield Users (Download Emails)
 *                                    tab: live Neon user rows (name,
 *                                    effective email, signup, talked,
 *                                    entitlement, direct-emailable)
 *                                    joined with SES follow-up state.
 *                                    ?q=&limit=&offset=, ?probe=1 for
 *                                    the tab-visibility probe (counts
 *                                    only, no rows). No export route:
 *                                    the list stays on this gated tab.
 *
 * Nothing here sends, publishes, deletes or changes a setting. The only
 * writes are the agent tables (migration 043). The SES routes are
 * counts only: no addresses, no bodies, ever. The faithshield-users
 * route is the one place names/emails are returned, to the house
 * owner/admin only, no-store, and nothing about the rows or the search
 * term is ever logged.
 */

const express = require('express');
const { db } = require('../db');
const agents = require('../lib/agents/phase1');
const neonPipe = require('../lib/agents/neonPipe');
const sesWire = require('../lib/sesWire');
const { requireRole } = require('../middleware/auth');

const router = express.Router();

function houseOnly(req, res, next) {
  if (!req.tenant || req.tenant.id !== agents.HOUSE_TENANT_ID) {
    return res.status(403).json({ ok: false, error: 'house_only' });
  }
  return next();
}
// Step 7: automation serves every customer tenant (own rows only,
// admin/owner), so it mounts BEFORE houseOnly. Everything below it
// (morning read, decisions, SES, FaithShield users) stays house-only.
router.use('/automation', requireRole('admin'), require('./automationStepA'));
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

router.post('/neon-refresh', async (req, res) => {
  // House tenant + owner/admin gates already applied by the router
  // above. Counts only ever come back; no names or emails exist in
  // the snapshot to leak.
  if (!neonPipe.neonConfigured()) {
    return res.status(503).json({
      ok: false,
      error: 'neon_not_configured',
      detail: 'NEON_READONLY_DATABASE_URL is not set on the host, so the live FaithShield user count is unknown (not zero).',
    });
  }
  const result = await neonPipe.refreshNeonSnapshot(db, {});
  if (!result.ok) {
    return res.status(502).json({
      ok: false,
      feed_down: true,
      error: 'neon_feed_down',
      detail: result.error,
    });
  }
  return res.json({
    ok: true,
    captured_at: result.captured_at,
    counts: result.counts,
  });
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

// SES wire status (2026-12-15): counts only, no addresses or bodies.
// Same house-only + admin gate as every route above.
router.get('/ses-queue', (req, res) => {
  try {
    return res.json({ ok: true, queue: sesWire.queueCounts(db) });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[agents/ses-queue]', e);
    return res.status(500).json({ ok: false, error: 'ses_queue_unreadable', detail: e.message });
  }
});

router.get('/ses-dead-list', (req, res) => {
  try {
    return res.json({ ok: true, dead_list: sesWire.deadListCounts(db) });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[agents/ses-dead-list]', e);
    return res.status(500).json({ ok: false, error: 'ses_dead_list_unreadable', detail: e.message });
  }
});

// FaithShield Users (Download Emails) tab, 2026-12-15. House tenant +
// owner/admin gates already applied by the router above; the average
// Manna user never reaches this. Live read-only Neon SELECT (see
// neonPipe.fetchFaithshieldUsers); follow-up state joined from the
// SES wire tables by effective email. Not configured reads plain
// unknown (503), a Neon failure reads plain feed down (502), and
// neither state ever carries placeholder rows.
router.get('/faithshield-users', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const probe = req.query.probe === '1';
  const page = neonPipe.clampUsersPage({
    q: typeof req.query.q === 'string' ? req.query.q : '',
    limit: probe ? 1 : req.query.limit,
    offset: probe ? 0 : req.query.offset,
  });
  const result = await neonPipe.fetchFaithshieldUsers(page);
  if (!result.ok && !result.configured) {
    return res.status(503).json({
      ok: false,
      error: 'neon_not_configured',
      detail: 'NEON_READONLY_DATABASE_URL is not set on the host, so the FaithShield user list is unknown (not zero).',
    });
  }
  if (!result.ok) {
    // Sanitized detail only (status/timeout): no rows, no search term,
    // no credential, nothing logged with PII in it.
    // eslint-disable-next-line no-console
    console.error('[agents/faithshield-users] feed_down');
    return res.status(502).json({
      ok: false,
      feed_down: true,
      error: 'neon_feed_down',
      detail: result.error,
    });
  }
  if (probe) {
    return res.json({
      ok: true,
      probe: true,
      total: result.total,
      direct_emailable_matching: result.direct_emailable_matching,
      fetched_at: result.fetched_at,
    });
  }
  const users = neonPipe.joinFollowUpState(db, result.users);
  return res.json({
    ok: true,
    users,
    total: result.total,
    direct_emailable_matching: result.direct_emailable_matching,
    limit: result.limit,
    offset: result.offset,
    fetched_at: result.fetched_at,
  });
});

module.exports = router;
