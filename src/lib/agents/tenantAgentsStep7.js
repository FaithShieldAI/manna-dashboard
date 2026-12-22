'use strict';
// Step 7: open the agents to all customers, Heavy plans first.
// Every customer gets their OWN settings, jobs, minute pool, tier
// limits, dollar cap, and first-run OKs: those rows were tenant-keyed
// from Step A on, this module adds the per-customer opt-in switch and
// the plan limits, and the router now serves req.tenant instead of
// the house tenant. House-only controls stay house-only: the HeyGen
// wallet alarm route already refuses non-house (videos.js), the
// morning read / agent-team routes stay behind houseOnly in
// agents.js, and the house first-run OK satisfies nobody else (each
// lane gate reads the caller's own settings row).
// Plan limits (Michael's spec): collection Starter 100/day, Heavy
// 250/day; social Starter off, Heavy 10 3/day, Heavy 30 6/day; video
// minute pool Heavy 10 = 10, Heavy 30 = 30 (videoPacks, already
// tenant-scoped). pro/influencer/agency/unknown: agents off until
// Michael rules. House tenant 1 exempt (seed plan is not a bought
// tier) with Heavy 30 limits. Env kill switches still OFF by default
// and still required on top of the per-customer opt-in.
const A = require('./automationStepA');
const HOUSE = 1;
const LIMITS = {
  starter: { agents: true, collect_per_day: 100, social_per_day: 0, video_minutes: 0 },
  heavy10: { agents: true, collect_per_day: 250, social_per_day: 3, video_minutes: 10 },
  heavy30: { agents: true, collect_per_day: 250, social_per_day: 6, video_minutes: 30 },
  house: { agents: true, collect_per_day: 250, social_per_day: 6, video_minutes: null },
};
const OFF = { agents: false, collect_per_day: 0, social_per_day: 0, video_minutes: 0 };

function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function planFor(db, t, opts = {}) {
  if (t === HOUSE) return 'house';
  if (opts.plan) return String(opts.plan).toLowerCase();
  try {
    const r = db.prepare('SELECT plan FROM tenants WHERE id=?').get(t);
    return r && r.plan ? String(r.plan).toLowerCase() : 'unknown';
  } catch (e) { return 'unknown'; }
}
function limits(plan) { return LIMITS[plan] || OFF; }
function settingsRow(db, t) {
  A.settings(db, t); // ensures row
  return db.prepare('SELECT * FROM automation_settings WHERE tenant_id=?').get(t);
}
// Per-customer opt-in. House always enabled; pre-migration column
// absent = customers off, fail closed.
function agentsEnabled(db, t) {
  if (t === HOUSE) return true;
  try {
    const r = db.prepare('SELECT agents_enabled FROM automation_settings WHERE tenant_id=?').get(t);
    return !!(r && r.agents_enabled);
  } catch (e) { return false; }
}
function setEnabled(db, t, on, by, opts = {}) {
  settingsRow(db, t);
  db.prepare("UPDATE automation_settings SET agents_enabled=?,agents_enabled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),agents_enabled_by=? WHERE tenant_id=?")
    .run(on ? 1 : 0, String(by || 'owner').slice(0, 60), t);
  audit(db, t, on ? 'agents_enabled' : 'agents_disabled', null);
  return status(db, t, opts);
}
// Tenant gate every lane runs after its kill switches: plan must
// allow agents and the customer must have opted in. Returns limits.
function gateTenant(db, t, opts = {}) {
  const plan = planFor(db, t, opts);
  const lim = limits(plan);
  if (!lim.agents) return { ok: false, reason: 'tier_off', plan, limits: lim };
  if (!agentsEnabled(db, t)) return { ok: false, reason: 'agents_not_enabled', plan, limits: lim };
  return { ok: true, plan, limits: lim };
}
function enabledTenants(db) {
  const out = new Set([HOUSE]);
  try {
    for (const r of db.prepare('SELECT tenant_id FROM automation_settings WHERE agents_enabled=1').all()) {
      out.add(r.tenant_id);
    }
  } catch (e) { /* pre-migration: house only */ }
  return [...out].sort((a, b) => a - b);
}
// One hourly timer for every opted-in tenant; each lane's own gates
// (switches, cap, first-run OK, tier) decide per tenant. A lane
// failure for one tenant never stops the others. Counts only: the
// lanes audit their own runs.
let timer = null;
function startAllTimers(db, lanes, opts = {}) {
  if (timer) return timer;
  const tick = async () => {
    for (const t of enabledTenants(db)) {
      for (const lane of ['collect', 'enrich', 'social']) {
        if (!lanes[lane]) continue;
        try { await lanes[lane](db, t, opts); } catch (e) { /* lane audits */ }
      }
    }
  };
  timer = setInterval(() => { tick().catch(() => {}); }, opts.intervalMs || 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}
function status(db, t, opts = {}) {
  const plan = planFor(db, t, opts);
  const lim = limits(plan);
  let minutePool = null;
  try {
    minutePool = require('../videoPacks').poolState(db, t, plan === 'house' ? 'heavy30' : plan);
  } catch (e) { minutePool = null; } // video tables absent: unknown, not zero
  return {
    tenant_id: t, is_house: t === HOUSE, plan, limits: lim,
    agents_enabled: agentsEnabled(db, t),
    minute_pool: minutePool,
    note: t === HOUSE
      ? 'House tenant. Wallet alarm and morning read stay house-only.'
      : 'Your agents run on your settings, cap, and first-run OKs only.',
  };
}
module.exports = { HOUSE, LIMITS, planFor, limits, agentsEnabled,
  setEnabled, gateTenant, enabledTenants, startAllTimers, status };
