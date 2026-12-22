'use strict';
// Step 3: daily scheduled collection, server-side inside Manna only.
// No Muse-side fetching. Kill switches OFF by default; every gate below
// must pass before any source is touched. Counts only in logs/reports:
// addresses live only in automation_pool_contacts, never in audit detail.
const A = require('./automationStepA');
const T = require('./tenantAgentsStep7');
const BATCH = 25; // found per instruction per day, under the daily ceiling
const MAX_ATTEMPTS = 3; // zero/error attempts per job per day, hourly tick spacing
const ROLE = /^(info|contact|hello|admin|support|office|team|mail|enquiries|inquiries)@/i;
const FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function settings(db, t) {
  A.settings(db, t); // ensures row
  return db.prepare('SELECT * FROM automation_settings WHERE tenant_id=?').get(t);
}
function updateSettings(db, t, p) {
  settings(db, t);
  const clean = {};
  if (p.daily_ceiling !== undefined) {
    const n = Number(p.daily_ceiling);
    if (!Number.isInteger(n) || n < 1 || n > 5000) throw Object.assign(new Error('ceiling'), { code: 'bad_ceiling' });
    clean.daily_ceiling = n;
  }
  if (p.ai_spend_cap_cents !== undefined) {
    if (p.ai_spend_cap_cents === null || p.ai_spend_cap_cents === '') clean.ai_spend_cap_cents = null; // null = do not run
    else {
      const n = Number(p.ai_spend_cap_cents);
      if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error('cap'), { code: 'bad_spend_cap' });
      clean.ai_spend_cap_cents = n;
    }
  }
  if (p.weekdays_only !== undefined) clean.weekdays_only = p.weekdays_only ? 1 : 0;
  if (p.contact_type !== undefined) {
    if (!['none', 'public_email', 'contact_form', 'handle_only', 'business_email'].includes(p.contact_type)) {
      throw Object.assign(new Error('contact'), { code: 'bad_contact_type' });
    }
    clean.contact_type = p.contact_type;
  }
  for (const [k, v] of Object.entries(clean)) {
    db.prepare('UPDATE automation_settings SET ' + k + '=? WHERE tenant_id=?').run(v, t);
  }
  audit(db, t, 'collect_settings_saved', Object.keys(clean).join(','));
  return settings(db, t);
}
function firstRunOk(db, t, by) {
  settings(db, t);
  db.prepare("UPDATE automation_settings SET first_run_ok_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),first_run_ok_by=? WHERE tenant_id=?")
    .run(String(by || 'michael').slice(0, 60), t);
  audit(db, t, 'collect_first_run_ok', null);
  return settings(db, t);
}
// Weekday and run day are Pacific time, plainly: the screen says so.
function pacificDay(now = new Date()) {
  const parts = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(now)) {
    parts[x.type] = x.value;
  }
  return { day: parts.year + '-' + parts.month + '-' + parts.day,
    weekend: parts.weekday === 'Sat' || parts.weekday === 'Sun' };
}
// Gate check, in order. Returns {ok} or {ok:false, reason}. Pure/read-only.
function gate(db, t, env = process.env, now = new Date(), opts = {}) {
  const sw = A.switches(env);
  if (!sw.master || !sw.collect) return { ok: false, reason: 'kill_switch_off' };
  const tg = T.gateTenant(db, t, opts); // Step 7: plan + per-customer opt-in
  if (!tg.ok) return { ok: false, reason: tg.reason, plan: tg.plan };
  const s = settings(db, t);
  if (!A.spendCapAllowsRun(s)) return { ok: false, reason: 'spend_cap_not_set' }; // null = do not run, never unlimited
  if (!s.first_run_ok_at) return { ok: false, reason: 'first_run_waiting_michael_ok' };
  if (s.weekdays_only && pacificDay(now).weekend) return { ok: false, reason: 'weekend_weekdays_only' };
  // Step 7 plan ceiling: Starter 100/day, Heavy 250/day, whichever is
  // lower against the customer's own daily_ceiling setting.
  const effective = { ...s, daily_ceiling: Math.min(s.daily_ceiling, tg.limits.collect_per_day) };
  return { ok: true, settings: effective, plan: tg.plan, limits: tg.limits };
}
function confirmedJobs(db, t) {
  return db.prepare("SELECT * FROM automation_instructions WHERE tenant_id=? AND status='active' AND confirmed_at IS NOT NULL AND job_json IS NOT NULL ORDER BY id").all(t);
}
function todayCount(db, t, day) {
  const r = db.prepare('SELECT COALESCE(SUM(found),0) n FROM automation_collect_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  return r.n;
}
function mask(email) { const [a, b] = String(email).split('@'); return (a || '').slice(0, 2) + '***@' + (b || ''); }
function deadListed(db, email) {
  try { return !!db.prepare('SELECT 1 FROM email_dead_list WHERE LOWER(email)=LOWER(?)').get(email); }
  catch (e) { return false; } // table absent in some trees: gate noted, not claimed
}
// Every address Manna already knows for this tenant: existing leads
// (influencers, about 15k house) plus pool contacts in EVERY status
// (pooled, kept, discarded), so kept/discarded never come back daily.
// Passed to the YouTube collector as knownEmails, same as leads route.
function knownEmails(db, t) {
  const out = new Set();
  try {
    for (const r of db.prepare('SELECT LOWER(email) e FROM influencers WHERE tenant_id=? AND email IS NOT NULL').all(t)) out.add(r.e);
  } catch (e) { /* table absent in some test trees */ }
  try {
    for (const r of db.prepare('SELECT LOWER(email) e FROM automation_pool_contacts WHERE tenant_id=?').all(t)) out.add(r.e);
  } catch (e) { /* pre-migration tree */ }
  return out;
}
function existingLead(db, t, email) {
  try { return !!db.prepare('SELECT 1 FROM influencers WHERE tenant_id=? AND LOWER(email)=?').get(t, email); }
  catch (e) { return false; }
}
// Vet one batch: format, role flag, dead list, dedupe in batch, existing
// leads, and pool contacts in every status (pooled/kept/discarded).
// Returns counts + rows to hold. Vetted = passes offline checks only;
// never claims consent or deliverability.
function vet(db, t, emails) {
  const gated = {}; const rows = []; const seen = new Set();
  const bump = k => { gated[k] = (gated[k] || 0) + 1; };
  for (const raw of emails) {
    const email = String(raw || '').trim().toLowerCase();
    if (!FORMAT.test(email)) { bump('bad_format'); continue; }
    if (seen.has(email)) { bump('duplicate_batch'); continue; }
    seen.add(email);
    if (deadListed(db, email)) { bump('dead_list'); continue; }
    if (existingLead(db, t, email)) { bump('duplicate_existing_lead'); continue; }
    const dupe = db.prepare('SELECT 1 FROM automation_pool_contacts WHERE tenant_id=? AND LOWER(email)=?').get(t, email);
    if (dupe) { bump('duplicate_pool'); continue; }
    const role = ROLE.test(email);
    if (role) bump('role_address_flagged');
    rows.push({ email, vetted: role ? 0 : 1, gated_reason: role ? 'role_address' : null });
  }
  return { rows, gated, vetted: rows.filter(r => r.vetted).length };
}
// Default source: YouTube only, via Manna's existing server-side collector
// (polite delays built in). Other platforms are NOT wired: stub counts.
async function defaultSource(job, limit, known) {
  const platforms = Array.isArray(job.platforms) ? job.platforms : ['youtube'];
  const notWired = platforms.filter(p => p !== 'youtube');
  let leads = [];
  if (platforms.includes('youtube') || !Array.isArray(job.platforms)) {
    const youtube = require('../collectors/youtube');
    const langs = Array.isArray(job.languages) ? job.languages : [];
    const keywords = ['faith-based influencer', 'christian influencer', 'pastor youtube',
      ...langs.filter(l => l !== 'en').map(l => 'christian influencer ' + l)].slice(0, 5);
    leads = await youtube.collect({ keywords, maxPerKeyword: 8, maxLeads: limit, noDelay: false, knownEmails: known });
  }
  return { emails: leads.flatMap(l => l.emails || []), not_wired: notWired,
    usage: { tokens_in: 0, tokens_out: 0, ai_model: 'none-no-ai', ai_cost_cents: 0, metered: true } };
}
// One pass at a time per tenant: a run longer than the hourly tick must
// not double-insert. Second caller gets already_running, touches nothing.
const inFlight = new Set();
async function runDaily(db, t, opts = {}) {
  if (inFlight.has(t)) return { ran: false, reason: 'already_running', found: 0 };
  inFlight.add(t);
  try { return await runDailyInner(db, t, opts); }
  finally { inFlight.delete(t); }
}
// One daily pass. sourceFn is a test seam. Never throws to the timer.
async function runDailyInner(db, t, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || new Date();
  const day = pacificDay(now).day;
  const g = gate(db, t, env, now, opts);
  if (!g.ok) { audit(db, t, 'collect_skipped', g.reason); return { ran: false, reason: g.reason, found: 0 }; }
  const jobs = confirmedJobs(db, t);
  if (!jobs.length) { audit(db, t, 'collect_skipped', 'no_confirmed_jobs'); return { ran: false, reason: 'no_confirmed_jobs', found: 0 }; }
  // Spend cap enforcement uses metered AI cost logged per run today.
  // Unmetered runs are counted and reported, never treated as $0 proof.
  const spent = db.prepare('SELECT COALESCE(SUM(ai_cost_cents),0) c, COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) u FROM automation_collect_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  if (spent.c >= g.settings.ai_spend_cap_cents) { audit(db, t, 'collect_skipped', 'spend_cap_reached'); return { ran: false, reason: 'spend_cap_reached', found: 0, metered_cost_cents_today: spent.c, unmetered_runs_today: spent.u }; }
  let remaining = g.settings.daily_ceiling - todayCount(db, t, day);
  if (remaining <= 0) { audit(db, t, 'collect_skipped', 'daily_ceiling_reached'); return { ran: false, reason: 'daily_ceiling_reached', found: 0 }; }
  const sourceFn = opts.sourceFn || defaultSource;
  const summary = { ran: true, day, jobs: 0, found: 0, vetted: 0, gated: {}, not_wired: [], tokens_in: 0, tokens_out: 0, ai_cost_cents: 0, unmetered_runs: 0 };
  for (const row of jobs) {
    if (remaining <= 0) break;
    const prior = db.prepare('SELECT COUNT(*) attempts, COALESCE(SUM(found),0) found FROM automation_collect_runs WHERE tenant_id=? AND instruction_id=? AND run_day=?').get(t, row.id, day);
    if (prior.found > 0) continue; // nonzero run ends the job's day
    if (prior.attempts >= MAX_ATTEMPTS) continue; // zero/error retry bound
    const job = JSON.parse(row.job_json);
    // Contact type is stated per job via Scribe; all four allowed.
    // A job that never stated one collects nothing.
    if (!['public_email','business_email','contact_form','handle_only'].includes(job.contact_type)) {
      audit(db, t, 'collect_skipped', 'job_contact_type_not_stated'); continue;
    }
    const limit = Math.min(BATCH - prior.found, remaining);
    let out;
    try { out = await sourceFn(job, limit, knownEmails(db, t)); }
    catch (e) {
      try { db.prepare("INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,found,vetted,outcome) VALUES(?,?,?,0,0,'error')").run(t, row.id, day); } catch (e2) {}
      audit(db, t, 'collect_source_failed', 'instruction_' + row.id); summary.jobs += 1; continue;
    }
    const emails = (out.emails || []).slice(0, limit);
    // Only public_email / business_email jobs pool addresses. A
    // handle_only or contact_form job must NOT store emails: any the
    // source surfaced are dropped, counted gated, never written.
    const storeEmails = job.contact_type === 'public_email' || job.contact_type === 'business_email';
    const v = storeEmails ? vet(db, t, emails)
      : { rows: [], vetted: 0, gated: emails.length ? { email_not_stored_contact_type: emails.length } : {} };
    const u = out.usage || null; // no usage reported = unmetered, stated plainly
    // Pool item + contacts + run row in ONE transaction: a failure
    // leaves nothing half-written.
    try {
      db.exec('BEGIN IMMEDIATE');
      if (emails.length > 0) { // zero-found: no empty pool approval item
        const pool = db.prepare('INSERT INTO automation_pool_items(tenant_id,instruction_id,found,vetted,gated_json,sample_masked) VALUES(?,?,?,?,?,?)')
          .run(t, row.id, emails.length, v.vetted, JSON.stringify(v.gated),
            JSON.stringify(v.rows.slice(0, 5).map(r => mask(r.email))));
        for (const r of v.rows) {
          db.prepare('INSERT INTO automation_pool_contacts(tenant_id,pool_item_id,email,vetted,gated_reason) VALUES(?,?,?,?,?)')
            .run(t, pool.lastInsertRowid, r.email, r.vetted, r.gated_reason);
        }
      }
      db.prepare('INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,found,vetted,tokens_in,tokens_out,ai_model,ai_cost_cents,metered,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(t, row.id, day, emails.length, v.vetted,
          u ? (u.tokens_in | 0) : 0, u ? (u.tokens_out | 0) : 0,
          u ? String(u.ai_model || 'unknown').slice(0, 80) : null,
          u ? (u.ai_cost_cents | 0) : 0, u && u.metered ? 1 : 0, emails.length ? 'found' : 'zero');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) {}
      audit(db, t, 'collect_write_failed', 'instruction_' + row.id);
      continue;
    }
    summary.tokens_in += u ? (u.tokens_in | 0) : 0;
    summary.tokens_out += u ? (u.tokens_out | 0) : 0;
    summary.ai_cost_cents += u ? (u.ai_cost_cents | 0) : 0;
    if (!u || !u.metered) summary.unmetered_runs += 1;
    summary.jobs += 1; summary.found += emails.length; summary.vetted += v.vetted;
    for (const [k, n] of Object.entries(v.gated)) summary.gated[k] = (summary.gated[k] || 0) + n;
    summary.not_wired.push(...(out.not_wired || []));
    remaining -= emails.length;
  }
  summary.cost_per_contact_cents = summary.found ? Math.round(summary.ai_cost_cents / summary.found * 100) / 100 : null;
  audit(db, t, 'collect_daily', 'jobs=' + summary.jobs + ' found=' + summary.found + ' vetted=' + summary.vetted + ' tokens=' + (summary.tokens_in + summary.tokens_out) + ' ai_cents=' + summary.ai_cost_cents + ' unmetered=' + summary.unmetered_runs);
  return summary;
}
// Server timer: hourly tick, daily pass decides. Started when the
// automation router loads at boot; gates keep it inert while OFF.
let timer = null;
function startCollectorTimer(db, t, opts = {}) {
  if (timer) return timer;
  const tick = () => { runDaily(db, t, opts).catch(() => {}); };
  timer = setInterval(tick, opts.intervalMs || 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}
function status(db, t, env = process.env, now = new Date()) {
  const s = settings(db, t);
  return {
    switches: A.switches(env), gate: gate(db, t, env, now), plan: T.planFor(db, t), limits: T.limits(T.planFor(db, t)), agents_enabled: T.agentsEnabled(db, t),
    settings: { daily_ceiling: s.daily_ceiling, ai_spend_cap_cents: s.ai_spend_cap_cents,
      weekdays_only: !!s.weekdays_only,
      first_run_ok: !!s.first_run_ok_at },
    confirmed_jobs: confirmedJobs(db, t).length,
    job_contact_types: [...new Set(confirmedJobs(db, t).map(r => { try { return JSON.parse(r.job_json).contact_type || 'not_stated'; } catch (e) { return 'not_stated'; } }))],
    runs_today: db.prepare('SELECT COUNT(*) n FROM automation_collect_runs WHERE tenant_id=? AND run_day=?').get(t, pacificDay(now).day).n,
    last_run_at: (db.prepare('SELECT MAX(created_at) m FROM automation_collect_runs WHERE tenant_id=?').get(t) || {}).m || null,
    today_found: todayCount(db, t, pacificDay(now).day),
    today_metering: db.prepare('SELECT COALESCE(SUM(tokens_in),0) tokens_in,COALESCE(SUM(tokens_out),0) tokens_out,COALESCE(SUM(ai_cost_cents),0) ai_cost_cents,COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) unmetered_runs FROM automation_collect_runs WHERE tenant_id=? AND run_day=?').get(t, pacificDay(now).day),
    sources_wired: ['youtube'], sources_not_wired: ['instagram', 'tiktok', 'facebook', 'x', 'linkedin', 'podcast'],
  };
}
module.exports = { gate, runDaily, updateSettings, firstRunOk, status, vet, mask, startCollectorTimer, knownEmails, pacificDay, BATCH, MAX_ATTEMPTS };
