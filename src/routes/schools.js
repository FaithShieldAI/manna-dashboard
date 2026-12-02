'use strict';
/**
 * School Athletics API (2026-12-01) — the house's Christian schools
 * list, browsable from the dashboard's School Athletics tab.
 *
 *   GET /api/schools/summary
 *   GET /api/schools?q=&state=&level=&limit=&offset=
 *
 * ACCESS: house tenant only (tenant 1). Every route sits behind
 * requireHouseTenant (src/lib/schoolAthletics.js); any other tenant
 * gets 403, and the dashboard tab button stays hidden unless the
 * summary call answers OK — the same hidden-tab + server-gate shape
 * as the PR section. The dataset itself is a committed repo file
 * (data/seed/schools-christian.json), read through the lib; nothing
 * here touches the database.
 */
const express = require('express');
const { summary, query, requireHouseTenant, LEVELS } = require('../lib/schoolAthletics');

const router = express.Router();
router.use(requireHouseTenant);

router.get('/summary', (req, res) => {
  res.json({ ok: true, ...summary() });
});

router.get('/', (req, res) => {
  const { q, state, level } = req.query;
  if (level && !LEVELS.includes(level)) {
    return res.status(400).json({ ok: false, error: 'invalid_level' });
  }
  if (state && !/^[A-Za-z]{2}$/.test(String(state))) {
    return res.status(400).json({ ok: false, error: 'invalid_state' });
  }
  res.json({ ok: true, ...query({ q, state, level, limit: req.query.limit, offset: req.query.offset }) });
});

module.exports = router;
