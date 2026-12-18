'use strict';
/**
 * Armor Bearer affiliates pull, inside Manna (2026-12-17).
 *
 * Replaces the Muse cron ab-affiliates-sync (every 10 minutes, 144
 * agent runs a day). Manna's own agent-team timer calls pullAbCounts()
 * each cycle; Manna reads the Armor Bearer dashboard-read door itself,
 * classifies under the counting rule (test and second accounts not
 * counted, src/lib/abAffiliates.js), and stores the counts. No Muse,
 * no second token-guarded POST back into itself.
 *
 * Gates, both required, default OFF so deploying changes nothing:
 *   AB_SYNC_PULL=1     turn the pull on
 *   AB_READ_TOKEN      the read-door token (32+ chars), sent only in
 *                      the X-AB-Read-Key header, never in a URL
 * Optional:
 *   AB_READ_DOOR_URL   door address (default below, https only)
 *
 * Failure state lives in ab_sync_state (migration 049): consecutive
 * failures counted, reset on success. The old cron alerted Michael at
 * 12 straight failures (about three hours at the 15 minute agent cycle); this module does the same itself:
 * the failure that reaches the threshold emails Michael once through
 * the house mailer (src/lib/mailer.js, SES when wired, honest stub
 * until then), and the morning read carries the failure line
 * (src/lib/agents/phase1.js reads the same state). The alert record
 * (alert_status sent/stubbed) is what makes it once: later failures
 * in the same run do not re-alert. A stubbed alert is owed, not sent,
 * and is retried only once a real pipe is configured, mirroring the
 * sign-up backstop. A successful pull clears the count and the alert
 * record, so a later run of 12 alerts again. A failed pull never
 * overwrites the last good counts, and the stored feed still goes
 * stale after 30 minutes (abAffiliates FRESH_MS), so a dead door
 * reads feed down, not a stale number dressed as live.
 *
 * Red team 2026-12-17: the alert is claimed compare-and-swap before
 * sending (concurrent pulls cannot double-alert, a recovery after
 * the state read stops the send), completion only ever completes
 * its own claim while still at threshold (an alert finishing after
 * recovery must not resurrect 'sent' onto the recovered row and
 * suppress the next run), and a failure starting a new run clears
 * any leftover alert record.
 */
const { classifyAffiliates, storeAbCounts } = require('./abAffiliates');

const DEFAULT_DOOR_URL = 'https://muse4.pythonanywhere.com/armorbearer/api/dashboard-read';
const ALERT_AFTER_FAILURES = 12;
const ALERT_TO = 'michael@faithshield.ai';
const TIMEOUT_MS = 45000;

function abSyncPullEnabled(env) {
  const e = env || process.env;
  return String(e.AB_SYNC_PULL || '').trim() === '1'
    && typeof e.AB_READ_TOKEN === 'string'
    && e.AB_READ_TOKEN.trim().length >= 32;
}

function doorUrl(env) {
  const e = env || process.env;
  const raw = String(e.AB_READ_DOOR_URL || '').trim() || DEFAULT_DOOR_URL;
  const u = new URL(raw);
  if (u.protocol !== 'https:') throw new Error('AB_READ_DOOR_URL must be https');
  if (u.username || u.password || u.search) {
    throw new Error('AB_READ_DOOR_URL must carry no credentials or query');
  }
  return u.toString();
}

/**
 * Belt and braces for a local DB that applied an earlier draft of
 * migration 049 (before the alert columns were added to it): make
 * sure the table and columns exist so failure counting never breaks
 * on a missing column. Migration 049 remains the canonical schema.
 */
function ensureStateSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ab_sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    last_ok_at TEXT,
    last_failed_at TEXT,
    last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 300),
    alert_status TEXT CHECK (alert_status IS NULL OR alert_status IN ('sent', 'stubbed')),
    alert_attempted_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  const cols = db.prepare('PRAGMA table_info(ab_sync_state)').all().map((c) => c.name);
  if (!cols.includes('alert_status')) {
    db.exec(`ALTER TABLE ab_sync_state ADD COLUMN alert_status
      TEXT CHECK (alert_status IS NULL OR alert_status IN ('sent', 'stubbed'))`);
  }
  if (!cols.includes('alert_attempted_at')) {
    db.exec('ALTER TABLE ab_sync_state ADD COLUMN alert_attempted_at TEXT');
  }
}

function recordOutcome(db, ok, error) {
  const now = new Date().toISOString();
  try {
    ensureStateSchema(db);
    if (ok) {
      // Recovery clears a delivered alert record: a later run of
      // 12 failures is a new crossing and alerts again. A stubbed
      // (owed, undelivered) alert is preserved so it can still be
      // delivered once a real mail pipe exists.
      db.prepare(`
        INSERT INTO ab_sync_state (id, consecutive_failures, last_ok_at, updated_at)
        VALUES (1, 0, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          consecutive_failures = 0, last_ok_at = excluded.last_ok_at,
          last_error = NULL,
          alert_status = CASE WHEN alert_status = 'stubbed'
                              THEN 'stubbed' ELSE NULL END,
          alert_attempted_at = CASE WHEN alert_status = 'stubbed'
                              THEN alert_attempted_at ELSE NULL END,
          updated_at = excluded.updated_at
      `).run(now, now);
    } else {
      // A failure that starts a new run (previous count 0) clears any
      // leftover alert record: a 'sent' resurrected onto a recovered
      // row (alert completing after recovery, red team 2026-12-17)
      // otherwise suppresses the next run's threshold alert forever.
      db.prepare(`
        INSERT INTO ab_sync_state (id, consecutive_failures, last_failed_at, last_error, updated_at)
        VALUES (1, 1, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          consecutive_failures = ab_sync_state.consecutive_failures + 1,
          last_failed_at = excluded.last_failed_at,
          last_error = excluded.last_error,
          alert_status = CASE WHEN ab_sync_state.consecutive_failures = 0
                              THEN NULL ELSE ab_sync_state.alert_status END,
          alert_attempted_at = CASE WHEN ab_sync_state.consecutive_failures = 0
                              THEN NULL ELSE ab_sync_state.alert_attempted_at END,
          updated_at = excluded.updated_at
      `).run(now, String(error || 'unknown').slice(0, 300), now);
    }
  } catch (e) { /* pre-migration-049 DB: state is best effort */ }
}

function readAbSyncState(db) {
  try {
    const row = db.prepare('SELECT * FROM ab_sync_state WHERE id = 1').get();
    if (!row) return null;
    const failures = Number(row.consecutive_failures);
    return {
      consecutiveFailures: Number.isFinite(failures) && failures > 0
        ? Math.floor(failures) : 0,
      lastOkAt: row.last_ok_at,
      lastFailedAt: row.last_failed_at,
      lastError: row.last_error,
      alertStatus: row.alert_status || null,
      alertAttemptedAt: row.alert_attempted_at || null,
      alertDue: Number.isFinite(failures)
        && Math.floor(failures) >= ALERT_AFTER_FAILURES,
    };
  } catch (e) {
    return null;
  }
}

/**
 * The threshold-crossing alert. Sends at most once per failure run:
 * alert_status 'sent' stops every later cycle, and only a successful
 * pull clears it. 'stubbed' means no working mail pipe accepted it
 * (SES not wired yet, or the send failed): the alert is owed and is
 * retried on a later failed cycle only once a real pipe is
 * configured, never into the stub every cycle. Returns
 * { attempted, sent, stubbed } or null when no alert is due.
 * Never throws.
 */
async function maybeSendFailureAlert(db, mailer, state) {
  try {
    if (!state || state.alertStatus === 'sent'
        || (!state.alertDue && state.alertStatus !== 'stubbed')) return null;
    let pipeReady = false;
    try {
      pipeReady = typeof mailer.isSesConfigured === 'function'
        && !!mailer.isSesConfigured();
    } catch (e) { pipeReady = false; } // broken probe = no proven pipe, never a crash
    if (state.alertStatus === 'stubbed' && !pipeReady) {
      return { attempted: false, sent: false, stubbed: true, owed: true };
    }
    // Claim lease: an in-flight claim stamps alert_attempted_at with
    // extra fractional digits (see claim below); a completed stubbed
    // attempt rewrites it to a plain stamp. A recent claim-format
    // stamp is another pull's in-flight alert: retrying it now is
    // how concurrent pulls double-alert. After the lease it is a
    // crashed claim and retries like any owed stubbed alert.
    if (state.alertStatus === 'stubbed'
        && /\.\d{9}Z$/.test(state.alertAttemptedAt || '')) {
      const claimedMs = Date.parse(state.alertAttemptedAt);
      if (Number.isFinite(claimedMs)
          && claimedMs <= Date.now() + 5 * 60 * 1000
          && Date.now() - claimedMs < 5 * 60 * 1000) {
        return { attempted: false, sent: false, stubbed: true, owed: true };
      }
    }
    // Claim before sending, compare-and-swap on the alert record as
    // read: two concurrent failed pulls at the threshold cannot both
    // alert, and a recovery that landed after `state` was read
    // (count back below threshold) stops the send outright. The
    // claim writes 'stubbed' first, so a crash mid-send leaves the
    // alert owed, never marked sent. The attempted-at stamp carries
    // extra fractional digits so it is unique per claim and the
    // completion update below can only ever complete its own claim.
    const claimAt = new Date().toISOString().replace(/Z$/,
      `${String(Math.floor(Math.random() * 1000000)).padStart(6, '0')}Z`);
    let claimed = false;
    try {
      ensureStateSchema(db);
      const r = db.prepare(`
        UPDATE ab_sync_state
        SET alert_status = 'stubbed', alert_attempted_at = ?, updated_at = ?
        WHERE id = 1 AND (consecutive_failures >= ? OR alert_status = 'stubbed')
          AND alert_status IS ? AND alert_attempted_at IS ?
      `).run(claimAt, claimAt, ALERT_AFTER_FAILURES,
        state.alertStatus || null, state.alertAttemptedAt || null);
      claimed = r.changes > 0;
    } catch (e) { claimed = false; }
    if (!claimed) {
      return { attempted: false, sent: false, stubbed: true, owed: true };
    }
    const lines = [
      `Armor Bearer sync is failing: ${state.consecutiveFailures} straight failed pulls `
        + `(alert threshold ${ALERT_AFTER_FAILURES}).`,
      `Last good pull: ${state.lastOkAt || 'never recorded'}.`,
      `Last error: ${state.lastError || 'unknown'}.`,
      'The affiliate counts in Manna are the last good counts, not live, '
        + 'until a pull lands again.',
      'This alert sends once per failure run. The morning read carries '
        + 'the failure line until the sync recovers.',
    ];
    let result;
    try {
      result = await mailer.sendMail({
        to: ALERT_TO,
        subject: `Armor Bearer sync failing: ${state.consecutiveFailures} straight failures`,
        text: lines.join('\n'),
        campaign: 'ab-sync-alert',
        templateKey: 'ab-sync-alert',
      });
    } catch (e) {
      result = { ok: false, stubbed: true };
    }
    const sent = !!(result && result.ok && !result.stubbed);
    try {
      // Complete only our own claim, and only while the run is still
      // at/past threshold: if a pull recovered while the alert was in
      // flight, recovery cleared the claim and this update must not
      // resurrect 'sent' onto the recovered row (that suppressed the
      // next failure run's alert entirely, red team 2026-12-17).
      const completedAt = new Date().toISOString();
      db.prepare(`
        UPDATE ab_sync_state
        SET alert_status = CASE WHEN ? = 'sent'
              AND consecutive_failures < ? THEN NULL ELSE ? END,
            alert_attempted_at = CASE WHEN ? = 'sent'
              AND consecutive_failures < ? THEN NULL ELSE ? END,
            updated_at = ?
        WHERE id = 1 AND alert_attempted_at = ?
      `).run(sent ? 'sent' : 'stubbed', ALERT_AFTER_FAILURES,
        sent ? 'sent' : 'stubbed', sent ? 'sent' : 'stubbed',
        ALERT_AFTER_FAILURES, completedAt, completedAt, claimAt);
    } catch (e) { /* state is best effort; the return value stays honest */ }
    return { attempted: true, sent, stubbed: !sent };
  } catch (e) {
    return { attempted: false, sent: false, stubbed: true, owed: true };
  }
}

/**
 * One pull. opts: db, env, fetchFn (test seam), mailer (test seam;
 * defaults to the house mailer, stubbed honestly while SES is not
 * wired). Returns { ok:true, counts } / { ok:false, error,
 * consecutiveFailures, alert } / { skipped:true } when the gates are
 * off. Never throws.
 */
async function pullAbCounts(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  if (!o.force && !abSyncPullEnabled(env)) return { skipped: true, reason: 'gated_off' };
  const db = o.db || require('../db').db;
  const fetchFn = o.fetchFn || fetch;
  try {
    const token = String(env.AB_READ_TOKEN || '').trim();
    if (token.length < 32) throw new Error('AB_READ_TOKEN missing or shorter than 32');
    const res = await fetchFn(doorUrl(env), {
      headers: { 'X-AB-Read-Key': token, 'User-Agent': 'manna-ab-pull/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`read door HTTP ${res.status}`);
    const door = await res.json();
    if (!door || door.ok !== true) throw new Error('read door did not return ok');
    const list = door.affiliates && door.affiliates.list;
    if (!Array.isArray(list)) throw new Error('read door payload has no affiliates list');
    const classified = classifyAffiliates(list.map((a) => ({
      name: a && a.name, email: a && a.email, status: a && a.status,
    })));
    const receivedAt = storeAbCounts(classified, door.generated_at);
    recordOutcome(db, true);
    const owedState = readAbSyncState(db);
    const owedAlert = owedState && owedState.alertStatus === 'stubbed'
      ? await maybeSendFailureAlert(db, o.mailer || require('./mailer'), owedState)
      : null;
    return {
      ok: true,
      alert: owedAlert,
      receivedAt,
      counts: {
        approved: classified.approved, pending: classified.pending,
        rejected: classified.rejected, excluded: classified.excluded,
        raw_total: classified.raw_total,
      },
    };
  } catch (e) {
    const error = String((e && e.message) || e).slice(0, 300);
    recordOutcome(db, false, error);
    const state = readAbSyncState(db);
    const mailer = o.mailer || require('./mailer');
    const alert = await maybeSendFailureAlert(db, mailer, state);
    return {
      ok: false, error,
      consecutiveFailures: state ? state.consecutiveFailures : null,
      alert,
    };
  }
}

module.exports = {
  pullAbCounts, abSyncPullEnabled, readAbSyncState,
  DEFAULT_DOOR_URL, ALERT_AFTER_FAILURES, ALERT_TO,
};
