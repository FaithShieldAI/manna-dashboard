'use strict';
/**
 * Video minute pool + HeyGen wallet low-balance gate (prep 2026-12-21).
 *
 * Pool (Michael's direction): Heavy 10 = 10 video minutes/month,
 * Heavy 30 = 30. A paid pack adds 10 minutes to that month only.
 * Used minutes = completed/processing/queued jobs this month:
 * real duration_s when known, else a script-length estimate
 * (~800 chars/min, the pace videos.js already documents), so a
 * processing job still reserves pool. Failed jobs use nothing.
 *
 * Wallet: the ONLY balance read live code has is the existing door
 * shape: GET {HEYGEN_API_BASE}/v3/users/me with header X-Api-Key
 * (env HEYGEN_API_KEY, base env HEYGEN_API_BASE). This module reads
 * that same endpoint server-side, extracts a dollar balance from
 * the provider JSON defensively, caches 10 minutes, and NEVER
 * tops up, touches auto-reload, or sends email. Unknown balance
 * (not configured, provider error, no readable field) counts as
 * low for pack sales: fail closed, banner says could-not-read.
 * HeyGen docs put the balance at data.wallet.remaining_balance
 * with data.wallet.currency beside it; currency can be "credits",
 * not dollars. A non-USD currency is could-not-read (null here),
 * never compared against the dollar threshold.
 * Threshold: env HEYGEN_LOW_BALANCE_USD, default 25.
 */
const config = require('../config');
const { currentMonthKey } = require('./plans');

const PACK_MINUTES = 10;
const PACK_PRICE_CENTS = 5000; // $50 one pack (Michael, 2026-12-21)
const BASE_MINUTES = { heavy10: 10, heavy30: 30 };
const CHARS_PER_MINUTE = 800;

function lowThresholdUsd(env = process.env) {
  const n = Number(env.HEYGEN_LOW_BALANCE_USD);
  return Number.isFinite(n) && n > 0 ? n : 25;
}
function eligiblePlan(planKey) { return planKey === 'heavy10' || planKey === 'heavy30'; }

function extractBalanceUsd(json) {
  if (!json || typeof json !== 'object') return null;
  const spots = [json, json.data, json.wallet, json.data && json.data.wallet,
    json.billing, json.data && json.data.billing];
  const fields = ['remaining_balance', 'wallet_balance', 'balance_usd',
    'remaining_usd', 'balance', 'remaining_quota', 'quota_remaining'];
  // Fail closed on currency: if any spot names a currency that is
  // not USD (e.g. HeyGen "credits"), the number is not dollars and
  // must never be compared to the $ threshold. Could-not-read.
  for (const s of spots) {
    if (!s || typeof s !== 'object') continue;
    const cur = s.currency;
    if (cur != null && String(cur).trim() !== '' &&
        String(cur).trim().toLowerCase() !== 'usd') return null;
  }
  for (const s of spots) {
    if (!s || typeof s !== 'object') continue;
    for (const f of fields) {
      const v = s[f];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    }
  }
  return null;
}

let cache = null; // { at, status }
let fetchForTests = null;
async function walletStatus({ force = false } = {}) {
  const threshold = lowThresholdUsd();
  if (!force && cache && Date.now() - cache.at < 10 * 60 * 1000) return cache.status;
  let status;
  if (!config.heygenConfigured && !fetchForTests) {
    status = { known: false, balance_usd: null, low: true, threshold_usd: threshold,
      reason: 'heygen_not_configured' };
  } else {
    try {
      const doFetch = fetchForTests || fetch;
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 15000);
      let res;
      try {
        res = await doFetch(`${String(config.heygenApiBase).replace(/\/+$/, '')}/v3/users/me`, {
          method: 'GET', signal: ctl.signal,
          headers: { 'X-Api-Key': config.heygenApiKey || '' },
        });
      } finally { clearTimeout(to); }
      const json = await res.json().catch(() => null);
      const bal = res.status >= 200 && res.status < 300 ? extractBalanceUsd(json) : null;
      status = bal == null
        ? { known: false, balance_usd: null, low: true, threshold_usd: threshold,
            reason: 'balance_unreadable', provider_status: res.status }
        : { known: true, balance_usd: bal, low: bal < threshold, threshold_usd: threshold,
            reason: bal < threshold ? 'low_balance' : 'ok' };
    } catch (e) {
      status = { known: false, balance_usd: null, low: true, threshold_usd: threshold,
        reason: e && e.name === 'AbortError' ? 'heygen_timeout' : 'heygen_network_error' };
    }
  }
  cache = { at: Date.now(), status };
  return status;
}

function poolState(db, tenantId, planKey, monthKey = currentMonthKey()) {
  const baseMinutes = BASE_MINUTES[planKey] != null ? BASE_MINUTES[planKey] : null;
  let packMinutes = 0;
  try {
    const r = db.prepare(
      'SELECT COALESCE(SUM(minutes),0) AS m FROM video_minute_packs WHERE tenant_id=? AND month_key=?'
    ).get(tenantId, monthKey);
    packMinutes = r ? Number(r.m) || 0 : 0;
  } catch { packMinutes = 0; } // pre-migration copy: no packs yet
  const rows = db.prepare(
    `SELECT script, duration_s FROM video_jobs
     WHERE tenant_id=? AND status IN ('queued','processing','completed')
       AND created_at >= ?`).all(tenantId, `${monthKey}-01T00:00:00.000Z`);
  let used = 0;
  for (const r of rows) {
    used += r.duration_s != null && Number(r.duration_s) > 0
      ? Number(r.duration_s) / 60
      : Math.max(0.1, String(r.script || '').length / CHARS_PER_MINUTE);
  }
  const round = (n) => Math.round(n * 100) / 100;
  const total = baseMinutes == null ? null : baseMinutes + packMinutes;
  return {
    month_key: monthKey, base_minutes: baseMinutes, pack_minutes: packMinutes,
    total_minutes: total, used_minutes: round(used),
    remaining_minutes: total == null ? null : round(Math.max(0, total - used)),
    jobs_this_month: rows.length,
  };
}

/** Idempotent credit from a paid Stripe session. Returns true if new. */
function creditPack(db, { tenantId, sessionId, monthKey, amountCents }) {
  const info = db.prepare(
    `INSERT OR IGNORE INTO video_minute_packs
       (tenant_id, month_key, minutes, amount_cents, stripe_session_id)
     VALUES (?,?,?,?,?)`
  ).run(tenantId, monthKey || currentMonthKey(), PACK_MINUTES,
    amountCents || PACK_PRICE_CENTS, String(sessionId));
  return info.changes > 0;
}

function estimateScriptMinutes(script) {
  return Math.max(0.1, String(script || '').length / CHARS_PER_MINUTE);
}

module.exports = {
  PACK_MINUTES, PACK_PRICE_CENTS, BASE_MINUTES, eligiblePlan,
  lowThresholdUsd, extractBalanceUsd, walletStatus, poolState,
  creditPack, estimateScriptMinutes,
  _setFetchForTests(fn) { fetchForTests = fn; cache = null; },
  _resetForTests() { fetchForTests = null; cache = null; },
};
