'use strict';
/**
 * Manna Agent Team, Phase 1 (Michael's order, 2026-12-15).
 * Plan: MANNA-AGENT-TEAM-PLAN-2026-12-15, Phase 1 + roster 1, 2, 10, 13.
 *
 *   1  Morning Numbers   signups, warm leads, Armor Bearer affiliates,
 *                        email snapshot, all read live from Manna's own DB.
 *   2  Health            DB ping, migration version, last agent runs,
 *                        silent-agent detection, empty-tab completeness,
 *                        backup file age.
 *   10 Signup Watcher    lookers summary (the instant signup alert already
 *                        lives in src/routes/auth.js; this adds who looked,
 *                        from where, how far they got, who did not sign up).
 *   13 Project Manager   compiles the morning read: night movement, health
 *                        lines, decisions open, feed-down lines in plain
 *                        words.
 *
 * Rules held in code (plan rules 1, 7, 8, 9):
 *   - Read-only against product data. The only writes are agent_runs,
 *     morning_reads and agent_decisions (migration 043).
 *   - Nothing sends, publishes, deletes, spends or changes a setting.
 *   - A broken feed says feed down plainly, with the last true values and
 *     their time when a previous read holds them. Never placeholder zeros
 *     dressed as real numbers: a failed section is { feed_down: true },
 *     and a feed that has never synced reports count null, not 0.
 *   - One section failing never kills the compile or the product. Every
 *     section is wrapped; the failure becomes a line in the read.
 *   - Compile is idempotent per tenant + day (upsert), so a restart or a
 *     double cycle recompiles the same row instead of duplicating it.
 *   - Every agent cycle is recorded in agent_runs. Silence is detectable:
 *     no recent row for an agent is itself the alarm.
 */

const fs = require('fs');
const path = require('path');
const { BOT_RE } = require('../../middleware/visitTracking');
const neonPipe = require('./neonPipe');

const HOUSE_TENANT_ID = 1;
const AGENTS = ['morning_numbers', 'health', 'lookers', 'project_manager'];
// Worker cycles every 15 minutes; an agent with no run inside this window
// is silent (four missed cycles). Override with MANNA_AGENT_SILENT_MINUTES.
const DEFAULT_SILENT_MINUTES = 60;
// Armor Bearer affiliate counts count as a live feed for 30 minutes
// (src/lib/abAffiliates.js FRESH_MS); older is shown stamped stale, with
// its received time, never presented as live.
const AB_FRESH_MS = 30 * 60 * 1000;
// Armor Bearer pull failure alert threshold, same 12 straight failures
// the pull itself alerts on (src/lib/abSyncPull.js ALERT_AFTER_FAILURES).
// Read here directly from ab_sync_state so the compile stays read-only
// and never pulls the sync module (and its DB handle) into the read.
const AB_SYNC_ALERT_AFTER_FAILURES = 12;

function silentThresholdMinutes(env) {
  const n = parseInt((env || process.env).MANNA_AGENT_SILENT_MINUTES, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SILENT_MINUTES;
}

function iso(d) { return d.toISOString(); }
function hoursAgo(now, h) { return new Date(now.getTime() - h * 3600 * 1000); }

function tableExists(db, name) {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name);
  return !!row;
}

/**
 * House test/walk tenant rule, exactly as the instant signup alert uses it
 * (src/routes/auth.js, 2026-11-22): a 'walk' or 'walkthrough' slug segment
 * marks a test tenant. Those tenants never count as signups here either.
 */
function isTestTenantSlug(slug) {
  const segs = String(slug || '').toLowerCase().split('-');
  return segs.includes('walk') || segs.includes('walkthrough');
}

/**
 * Human visit test. Bot user agents are excluded with the same BOT_RE the
 * visit-tracking middleware uses to keep bots out of site_visits in the
 * first place (rows can still land via older code or direct writes, so the
 * read filters again). Machine clients the middleware does log (curl
 * keep-warm pings, wget, headless, script libraries) and PR-tracker /t/
 * pings are not lookers either; this matches the human class the
 * site-visits-read door already reports.
 */
const MACHINE_UA_RE = /^(curl|wget)\b|headless|python-requests|python-urllib|go-http-client|axios\/|node-fetch|postmanruntime|okhttp\/|java\/|libwww|insomnia\//i;
function isHumanVisit(userAgent, visitPath) {
  const ua = String(userAgent || '').trim();
  // No user agent at all is a script or a probe, never a person browsing.
  if (!ua) return false;
  if (BOT_RE.test(ua)) return false;
  if (MACHINE_UA_RE.test(ua)) return false;
  const p = String(visitPath || '');
  if (p === '/t' || p.startsWith('/t/')) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Agent run records
// ---------------------------------------------------------------------------

function recordRun(db, agent, status, startedAt, finishedAt, detail) {
  try {
    db.prepare(
      'INSERT INTO agent_runs (agent, status, started_at, finished_at, detail_json) VALUES (?, ?, ?, ?, ?)'
    ).run(agent, status, iso(startedAt), iso(finishedAt),
      JSON.stringify(detail || {}).slice(0, 4000));
  } catch (e) {
    // Recording must never take the product down (plan rule 9). The outside
    // watcher treats missing run rows as silence, so a lost record alarms
    // instead of hiding.
    // eslint-disable-next-line no-console
    console.error(`[agents] could not record ${agent} run:`, e.message);
  }
}

function lastRuns(db) {
  const out = {};
  for (const agent of AGENTS) {
    const row = db.prepare(
      'SELECT agent, status, started_at, finished_at FROM agent_runs WHERE agent = ? ORDER BY id DESC LIMIT 1'
    ).get(agent);
    out[agent] = row || null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Section helpers: a section either returns its numbers or throws; the
// compile wrapper turns a throw into a plain feed-down section.
// ---------------------------------------------------------------------------

function feedDownSection(name, err, previousSection, previousAt) {
  const section = {
    feed_down: true,
    error: String((err && err.message) || err || 'unknown error'),
    line: `Feed down: ${name}. The numbers for this section could not be read, so none are shown.`,
  };
  if (previousSection && !previousSection.feed_down) {
    // Last true values with their time, clearly stamped as old.
    section.last_true = previousSection;
    section.last_true_at = previousAt || null;
    section.line += ` Last true read: ${previousAt || 'time unknown'}.`;
  }
  return section;
}

// ---------------------------------------------------------------------------
// 1. Morning Numbers: signups
// ---------------------------------------------------------------------------

function signupsSection(db, now) {
  const since24 = iso(hoursAgo(now, 24));
  const since7d = iso(hoursAgo(now, 24 * 7));
  const rows = db.prepare(`
    SELECT s.created_at, s.landing_path, s.referrer,
           t.id AS tenant_id, t.name AS tenant_name, t.slug, t.plan,
           u.email AS user_email, u.display_name
    FROM signup_events s
    JOIN tenants t ON t.id = s.tenant_id
    LEFT JOIN users u ON u.id = s.user_id
    WHERE s.created_at >= ? AND s.tenant_id != ?
    ORDER BY s.created_at DESC
  `).all(since7d, HOUSE_TENANT_ID);
  const real = rows.filter(r => !isTestTenantSlug(r.slug));
  const in24 = real.filter(r => r.created_at >= since24);

  // Cross-check from tenants itself: new real tenants in each window,
  // whether or not a signup event was recorded for them.
  const tenantRows = db.prepare(
    'SELECT slug, created_at FROM tenants WHERE created_at >= ? AND id != ?'
  ).all(since7d, HOUSE_TENANT_ID);
  const realTenants = tenantRows.filter(r => !isTestTenantSlug(r.slug));

  return {
    signups_24h: in24.length,
    signups_7d: real.length,
    new_tenants_24h: realTenants.filter(r => r.created_at >= since24).length,
    new_tenants_7d: realTenants.length,
    test_signups_excluded_7d: rows.length - real.length,
    recent: real.slice(0, 20).map(r => ({
      tenant_name: r.tenant_name,
      slug: r.slug,
      plan: r.plan,
      email: r.user_email || null,
      display_name: r.display_name || null,
      // Query strings can carry tokens; the read needs the page, not them.
      landing_path: r.landing_path ? String(r.landing_path).split('?')[0] : null,
      referrer: r.referrer ? String(r.referrer).split('?')[0] : null,
      created_at: r.created_at,
    })),
    line: `Signups: ${in24.length} in 24 hours, ${real.length} in 7 days `
      + `(${realTenants.length} new tenants in 7 days, house test tenants excluded).`,
  };
}

// ---------------------------------------------------------------------------
// 10. Signup Watcher: lookers summary (human only)
// ---------------------------------------------------------------------------

function lookersSection(db, now) {
  const since24 = iso(hoursAgo(now, 24));
  const since7d = iso(hoursAgo(now, 24 * 7));
  // Grouped in SQL: compile cost tracks distinct session/page/agent
  // combinations, not raw pageviews, so a traffic spike cannot make the
  // synchronous compile block the product (plan rule 9).
  const groups = db.prepare(`
    SELECT path, referrer, user_agent, session_id, COUNT(*) AS views,
           SUM(created_at >= ?) AS views24
    FROM site_visits WHERE created_at >= ?
    GROUP BY path, referrer, user_agent, session_id
  `).all(since24, since7d);
  const human = groups.filter(r => isHumanVisit(r.user_agent, r.path));
  const sum = (list, key) => list.reduce((n, r) => n + (r[key] || 0), 0);
  const pageviews7d = sum(human, 'views');
  const pageviews24 = sum(human, 'views24');
  const totalViews7d = sum(groups, 'views');

  const sessions7d = new Set(human.map(r => r.session_id).filter(Boolean));
  const sessions24 = new Set(
    human.filter(r => r.views24 > 0).map(r => r.session_id).filter(Boolean));

  // Lookers who did not sign up: human sessions with no signup event.
  const signedSessions = new Set(
    db.prepare('SELECT session_id FROM signup_events WHERE session_id IS NOT NULL')
      .all().map(r => r.session_id)
  );
  const notSigned7d = [...sessions7d].filter(s => !signedSessions.has(s)).length;
  const notSigned24 = [...sessions24].filter(s => !signedSessions.has(s)).length;

  const topOf = (list, key, fallback) => {
    const counts = new Map();
    for (const r of list) {
      // Referrer query strings can carry tokens; report the page only.
      const raw = key === 'referrer' && r[key] ? String(r[key]).split('?')[0] : r[key];
      const k = (raw && String(raw).trim()) || fallback;
      counts.set(k, (counts.get(k) || 0) + r.views);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 5)
      .map(([value, views]) => ({ value, views }));
  };

  return {
    pageviews_24h: pageviews24,
    pageviews_7d: pageviews7d,
    lookers_24h: sessions24.size,
    lookers_7d: sessions7d.size,
    lookers_not_signed_up_24h: notSigned24,
    lookers_not_signed_up_7d: notSigned7d,
    machine_rows_excluded_7d: totalViews7d - pageviews7d,
    top_paths_7d: topOf(human, 'path', '/'),
    top_referrers_7d: topOf(human, 'referrer', '(direct)'),
    line: `Lookers (people only, machine traffic out): ${sessions24.size} in 24 hours, `
      + `${sessions7d.size} in 7 days. ${notSigned7d} looked in 7 days and did not sign up.`,
  };
}

// ---------------------------------------------------------------------------
// 1. Morning Numbers: warm leads, Armor Bearer affiliates, email snapshot
// ---------------------------------------------------------------------------

const WARM_STALE_MS = 72 * 3600 * 1000;
const EMAIL_STALE_MS = 24 * 3600 * 1000;

function warmLeadsSection(db, tenantId, now) {
  if (!tableExists(db, 'warm_leads') || !tableExists(db, 'warm_lead_segments')) {
    // Migration 039 ships these tables; missing means broken, not empty.
    throw new Error('warm lead tables missing (migration 039 not applied?)');
  }
  const segments = db.prepare(
    'SELECT segment_key, label, tracked FROM warm_lead_segments WHERE tenant_id = ? ORDER BY segment_key'
  ).all(tenantId);
  if (!segments.length) {
    // Same rule as the Warm Leads tab: no segments means the chain has
    // never synced, which is unknown, never a real zero.
    return {
      available: false, synced: false, count: null,
      line: 'Warm leads: not synced yet, count unknown (not zero).',
    };
  }
  const bySegment = segments.map(s => {
    const n = db.prepare(
      'SELECT COUNT(DISTINCT email) AS n FROM warm_leads WHERE tenant_id = ? AND segment_key = ?'
    ).get(tenantId, s.segment_key).n;
    return { segment_key: s.segment_key, label: s.label, warm: n, tracked: s.tracked };
  });
  const total = db.prepare(
    'SELECT COUNT(DISTINCT email) AS n FROM warm_leads WHERE tenant_id = ?'
  ).get(tenantId).n;
  const clickers = db.prepare(
    'SELECT COUNT(DISTINCT email) AS n FROM warm_leads WHERE tenant_id = ? AND clicks > 0'
  ).get(tenantId).n;
  let computedAt = null;
  if (tableExists(db, 'warm_lead_sync_state')) {
    const st = db.prepare(
      'SELECT computed_at FROM warm_lead_sync_state WHERE tenant_id = ?'
    ).get(tenantId);
    computedAt = st ? st.computed_at : null;
  }
  const parts = bySegment.map(s => `${s.label}: ${s.warm}`).join(', ');
  const computedAgeMs = computedAt && now
    ? now.getTime() - new Date(computedAt).getTime() : NaN;
  const stale = !(computedAgeMs >= 0 && computedAgeMs <= WARM_STALE_MS);
  return {
    available: true, synced: true, stale, count: total, clickers,
    by_segment: bySegment, computed_at: computedAt,
    line: `Warm leads: ${total} people (${clickers} clicked). By line: ${parts}.`
      + (computedAt ? ` List computed ${computedAt}.` : ' Compute time unknown.')
      + (stale ? ' Stale: the warm list has not recomputed inside 72 hours.' : ''),
  };
}

/**
 * Armor Bearer pull failure state (ab_sync_state, migration 049),
 * read-only. Below the alert threshold the count rides in the section
 * line without alarm; at or past it, sync_line is the failure alarm
 * the compile puts in feed_down_lines. No table or no row (pull never
 * ran, gate still off) is a clean zero, not a failure. An earlier-
 * draft table without alert columns still reports its failure count;
 * a corrupt count reports unknown and alarms; failure state older
 * than the counts on hand is stale (already recovered) and does not
 * false-alarm over fresh counts (red team 2026-12-17).
 */
function abSyncFailureState(db, countsReceivedAt) {
  const clean = {
    sync_consecutive_failures: 0, sync_last_ok_at: null,
    sync_last_error: null, sync_alert_status: null,
    sync_alert_due: false, sync_line: null,
  };
  if (!tableExists(db, 'ab_sync_state')) return clean;
  let row;
  try {
    row = db.prepare(
      'SELECT consecutive_failures, last_ok_at, last_failed_at, last_error, alert_status FROM ab_sync_state WHERE id = 1'
    ).get();
  } catch (e) {
    // Earlier draft of 049 without the alert columns (or without
    // last_failed_at): read what exists. Returning clean here hid
    // 15 straight failures behind a healthy-looking line (red team
    // 2026-12-17); only a truly unreadable table is a feed problem.
    try {
      row = db.prepare(
        'SELECT consecutive_failures, last_ok_at, last_error FROM ab_sync_state WHERE id = 1'
      ).get();
      if (row) { row.last_failed_at = null; row.alert_status = null; }
    } catch (e2) {
      return {
        sync_consecutive_failures: null, sync_last_ok_at: null,
        sync_last_error: null, sync_alert_status: null,
        sync_alert_due: true,
        sync_line: 'Armor Bearer sync state could not be read, so whether '
          + 'the sync is failing is unknown. The counts are the last good '
          + 'counts, not proven live.',
      };
    }
  }
  if (!row) return clean;
  const rawFailures = Number(row.consecutive_failures);
  if (!Number.isFinite(rawFailures) || rawFailures < 0) {
    // Corrupt count (text/negative from a restore): unknown, never a
    // clean zero and never a nonsense "-3 straight failed pulls".
    return {
      sync_consecutive_failures: null,
      sync_last_ok_at: row.last_ok_at || null,
      sync_last_error: row.last_error || null,
      sync_alert_status: row.alert_status || null,
      sync_alert_due: true,
      sync_line: 'Armor Bearer sync state is unreadable (failure count '
        + 'corrupt), so whether the sync is failing is unknown. The '
        + 'counts are the last good counts, not proven live.',
    };
  }
  const failures = Math.floor(rawFailures);
  if (!failures) return clean;
  // Stale failure state: counts landed (or a pull succeeded) after
  // the last recorded failure, so the run this row describes already
  // recovered and only the state write was lost. Alarming "not live"
  // over fresh counts is a false alarm; the next recorded failure
  // updates last_failed_at and the line returns on its own.
  const failedMs = Date.parse(row.last_failed_at || '');
  const recoveredMs = Math.max(
    Date.parse(countsReceivedAt || '') || NaN,
    Date.parse(row.last_ok_at || '') || NaN);
  if (Number.isFinite(failedMs) && Number.isFinite(recoveredMs)
      && recoveredMs > failedMs) {
    return { ...clean, sync_last_ok_at: row.last_ok_at || null };
  }
  const alertDue = failures >= AB_SYNC_ALERT_AFTER_FAILURES;
  return {
    sync_consecutive_failures: failures,
    sync_last_ok_at: row.last_ok_at || null,
    sync_last_error: row.last_error || null,
    sync_alert_status: row.alert_status || null,
    sync_alert_due: alertDue,
    sync_line: alertDue
      ? `Armor Bearer sync is failing: ${failures} straight failed pulls `
        + `(alert threshold ${AB_SYNC_ALERT_AFTER_FAILURES}), last good pull `
        + `${row.last_ok_at || 'never recorded'}, last error: ${row.last_error || 'unknown'}. `
        + 'The counts are the last good counts, not live.'
      : `Armor Bearer sync: ${failures} straight failed pull${failures === 1 ? '' : 's'}, `
        + `below the alert threshold of ${AB_SYNC_ALERT_AFTER_FAILURES}.`,
  };
}

function abAffiliatesSection(db, now) {
  if (!tableExists(db, 'ab_affiliate_counts')) {
    // Carry the sync state on the error so the compile can still name
    // a failing sync in the feed-down line instead of a generic
    // section failure (red team 2026-12-17).
    const err = new Error('ab_affiliate_counts table missing (migration 041 not applied?)');
    err.sync = abSyncFailureState(db);
    throw err;
  }
  const row = db.prepare(
    'SELECT approved, pending, rejected, excluded, raw_total, source_generated_at, received_at FROM ab_affiliate_counts WHERE id = 1'
  ).get();
  const sync = abSyncFailureState(db, row ? row.received_at : null);
  if (!row) {
    return {
      available: false, approved: null, ...sync,
      line: 'Armor Bearer affiliates: no counts received yet, count unknown (not zero).'
        + (sync.sync_line ? ` ${sync.sync_line}` : ''),
    };
  }
  const ageMs = now.getTime() - new Date(row.received_at).getTime();
  const stale = !(ageMs >= 0 && ageMs <= AB_FRESH_MS);
  return {
    available: true, stale,
    approved: row.approved, pending: row.pending, rejected: row.rejected,
    excluded: row.excluded, raw_total: row.raw_total,
    received_at: row.received_at, source_generated_at: row.source_generated_at,
    ...sync,
    line: `Armor Bearer affiliates: ${row.approved} approved, ${row.pending} pending `
      + `(counts received ${row.received_at}${stale ? ', stale: the sync has not landed inside 30 minutes' : ''}).`
      + (sync.sync_line ? ` ${sync.sync_line}` : ''),
  };
}

function emailSnapshotSection(db, tenantId, now) {
  if (!tableExists(db, 'email_snapshots')) {
    throw new Error('email_snapshots table missing');
  }
  const rows = db.prepare(`
    SELECT window_key, sent, opens, clicks, unsubs, bounces, replies, captured_at
    FROM email_snapshots WHERE tenant_id = ?
  `).all(tenantId);
  if (!rows.length) {
    return { available: false, line: 'Email: no snapshot captured yet, numbers unknown (not zero).' };
  }
  const windows = {};
  let latest = null;
  for (const r of rows) {
    windows[r.window_key] = {
      sent: r.sent, opens: r.opens, clicks: r.clicks,
      unsubs: r.unsubs, bounces: r.bounces, replies: r.replies,
      captured_at: r.captured_at,
    };
    if (!latest || r.captured_at > latest) latest = r.captured_at;
  }
  // Boot seeds zeroed starter rows for the house tenant (seed-demo-data),
  // so rows existing is not proof a snapshot was ever captured. All-zero
  // across every window including all-time means never captured: unknown,
  // never a real zero (a house that has sent mail has all-time sent > 0).
  const allZero = rows.every(r => !r.sent && !r.opens && !r.clicks
    && !r.unsubs && !r.bounces && !r.replies);
  if (allZero) {
    return { available: false, line: 'Email: no snapshot captured yet (only zeroed starter rows), numbers unknown (not zero).' };
  }
  const w24 = windows['24h'];
  // Judge staleness by the 24-hour window the line reports, not the
  // newest row of any window.
  const ageMs = now ? now.getTime() - new Date(w24 ? w24.captured_at : latest).getTime() : NaN;
  const stale = !(ageMs >= 0 && ageMs <= EMAIL_STALE_MS);
  return {
    available: true, stale, windows, latest_captured_at: latest,
    line: (w24
      ? `Email (combined, all pipes): ${w24.sent} sent in 24 hours, ${w24.opens} opens, `
        + `${w24.clicks} clicks, ${w24.bounces} bounces, ${w24.replies} replies. Snapshot ${w24.captured_at}.`
      : `Email: latest snapshot ${latest}; no 24-hour window in it.`)
      + (stale ? ' Stale: no email snapshot captured inside 24 hours.' : ''),
  };
}

// ---------------------------------------------------------------------------
// 2. Health and Self-Repair (report only in Phase 1: no deletes, no setting
// changes, no deploys; repair here means naming the stuck thing plainly)
// ---------------------------------------------------------------------------

const COMPLETENESS_TABLES = [
  // tenant-scoped key tabs for the house tenant
  { table: 'influencers', tenantScoped: true },
  { table: 'warm_leads', tenantScoped: true },
  { table: 'email_snapshots', tenantScoped: true },
  { table: 'email_campaigns', tenantScoped: true },
  { table: 'goals', tenantScoped: true },
  { table: 'sites', tenantScoped: true },
  { table: 'content_items', tenantScoped: true },
  { table: 'pr_targets', tenantScoped: true },
  // platform-wide
  { table: 'tenants', tenantScoped: false },
  { table: 'users', tenantScoped: false },
  { table: 'site_visits', tenantScoped: false },
  { table: 'signup_events', tenantScoped: false },
];

function backupAge(dbPath, now) {
  if (!dbPath || dbPath === ':memory:') {
    return { known: false, line: 'Last backup: unknown (no database file path to check beside).' };
  }
  const dir = path.dirname(path.resolve(dbPath));
  const mainName = path.basename(dbPath);
  const searchDirs = [dir, path.join(dir, 'backups')];
  let newest = null;
  for (const d of searchDirs) {
    const inBackupsDir = d !== dir;
    let names;
    try { names = fs.readdirSync(d); } catch (e) { continue; }
    for (const name of names) {
      if (name === mainName) continue;
      if (name.endsWith('-wal') || name.endsWith('-shm') || name.endsWith('-journal')) continue;
      // Beside the live DB, a stray .db file is another database, not a
      // backup; only backup-named files count there. Inside backups/,
      // the backup script's timestamped .db copies count.
      if (!/backup/i.test(name)
        && !(inBackupsDir && /\.(db|sqlite|sqlite3)$/i.test(name))) continue;
      try {
        const st = fs.statSync(path.join(d, name));
        if (!st.isFile()) continue;
        if (!newest || st.mtimeMs > newest.mtimeMs) {
          newest = { file: path.join(d, name), mtimeMs: st.mtimeMs };
        }
      } catch (e) { /* unreadable entry: skip, never throw */ }
    }
  }
  if (!newest) {
    return { known: false, line: 'Last backup: unknown (no backup file beside the database).' };
  }
  const ageHours = Math.max(0, (now.getTime() - newest.mtimeMs) / 3600000);
  return {
    known: true,
    file: newest.file,
    modified_at: new Date(newest.mtimeMs).toISOString(),
    age_hours: Math.round(ageHours * 10) / 10,
    line: `Last backup file: ${path.basename(newest.file)}, ${Math.round(ageHours * 10) / 10} hours old.`,
  };
}

function healthSection(db, opts) {
  const now = opts.now;
  const tenantId = opts.tenantId || HOUSE_TENANT_ID;
  const thresholdMin = opts.silentMinutes || silentThresholdMinutes(opts.env);
  const assumeRunning = new Set(opts.assumeRunning || []);

  // DB ping: throws if the database cannot answer, which the caller turns
  // into a feed-down health section instead of a crash.
  db.prepare('SELECT 1 AS ok').get();

  let migrationVersion = null;
  if (tableExists(db, 'schema_migrations')) {
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
    migrationVersion = row ? row.v : null;
  }

  const runs = tableExists(db, 'agent_runs') ? lastRuns(db) : {};
  const agents = AGENTS.map(agent => {
    const last = runs[agent] || null;
    const runningNow = assumeRunning.has(agent);
    let silent;
    let silentReason = null;
    if (runningNow) {
      silent = false;
    } else if (!last) {
      silent = true; silentReason = 'never ran';
    } else {
      const ageMin = (now.getTime() - new Date(last.finished_at).getTime()) / 60000;
      if (!Number.isFinite(ageMin)) {
        silent = true; silentReason = 'last run time unreadable';
      } else if (ageMin < -5) {
        silent = true; silentReason = 'last run time is in the future (clock wrong?)';
      } else {
        silent = ageMin > thresholdMin;
        if (silent) silentReason = `no run in ${Math.round(ageMin)} minutes (limit ${thresholdMin})`;
      }
    }
    return {
      agent,
      last_status: last ? last.status : null,
      last_finished_at: last ? last.finished_at : null,
      running_now: runningNow,
      silent,
      silent_reason: silentReason,
    };
  });
  const silentAgents = agents.filter(a => a.silent);

  const completeness = COMPLETENESS_TABLES.map(({ table, tenantScoped }) => {
    if (!tableExists(db, table)) {
      return { table, count: null, missing_table: true, empty: false };
    }
    const row = tenantScoped
      ? db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenantId)
      : db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    return { table, count: row.n, missing_table: false, empty: row.n === 0 };
  });
  const emptyTables = completeness.filter(c => c.empty).map(c => c.table);
  const missingTables = completeness.filter(c => c.missing_table).map(c => c.table);

  const dbPath = opts.dbPath || process.env.DATABASE_PATH
    || path.join(__dirname, '..', '..', 'data', 'd2rm-dashboard.db');
  const backup = backupAge(dbPath, now);

  const lines = [];
  lines.push(`Database: answering. Migration version: ${migrationVersion === null ? 'unknown' : migrationVersion}.`);
  if (silentAgents.length) {
    lines.push(`Silent agents: ${silentAgents.map(a => `${a.agent} (${a.silent_reason})`).join('; ')}. Silence is not health.`);
  } else {
    lines.push('Agents: all four reporting inside the limit.');
  }
  if (emptyTables.length) {
    lines.push(`Empty tabs (work items, counted not hidden): ${emptyTables.join(', ')}.`);
  }
  if (missingTables.length) {
    lines.push(`Missing tables: ${missingTables.join(', ')}.`);
  }
  lines.push(backup.line);

  return {
    db_ok: true,
    migration_version: migrationVersion,
    silent_threshold_minutes: thresholdMin,
    agents,
    silent_agents: silentAgents.map(a => a.agent),
    completeness,
    empty_tables: emptyTables,
    missing_tables: missingTables,
    backup,
    lines,
    line: lines.join(' '),
  };
}

// ---------------------------------------------------------------------------
// Decisions (the list waiting on Michael; agents report, he closes)
// ---------------------------------------------------------------------------

function openDecisions(db, tenantId) {
  return db.prepare(`
    SELECT id, title, detail, status, created_at FROM agent_decisions
    WHERE tenant_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC
  `).all(tenantId);
}

function addDecision(db, tenantId, title, detail) {
  if (typeof title !== 'string' || (detail != null && typeof detail !== 'string')) {
    const e = new Error('decision title is required (300 characters max)');
    e.code = 'bad_title';
    throw e;
  }
  const cleanTitle = title.trim();
  if (!cleanTitle || cleanTitle.length > 300) {
    const e = new Error('decision title is required (300 characters max)');
    e.code = 'bad_title';
    throw e;
  }
  const cleanDetail = detail == null ? null : detail.slice(0, 4000);
  const info = db.prepare(
    'INSERT INTO agent_decisions (tenant_id, title, detail) VALUES (?, ?, ?)'
  ).run(tenantId, cleanTitle, cleanDetail);
  return db.prepare(
    'SELECT id, tenant_id, title, detail, status, created_at, done_at FROM agent_decisions WHERE id = ?'
  ).get(info.lastInsertRowid);
}

function setDecisionStatus(db, tenantId, id, status, now) {
  if (status !== 'done' && status !== 'open') {
    const e = new Error("status must be 'done' or 'open'");
    e.code = 'bad_status';
    throw e;
  }
  const info = db.prepare(`
    UPDATE agent_decisions SET status = ?, done_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(status, status === 'done' ? iso(now || new Date()) : null, id, tenantId);
  if (!info.changes) return null;
  return db.prepare(
    'SELECT id, tenant_id, title, detail, status, created_at, done_at FROM agent_decisions WHERE id = ?'
  ).get(id);
}

// ---------------------------------------------------------------------------
// 13. Project Manager compile
// ---------------------------------------------------------------------------

function previousRead(db, tenantId, beforeDate) {
  try {
    const row = db.prepare(`
      SELECT read_date, payload_json, compiled_at FROM morning_reads
      WHERE tenant_id = ? AND read_date < ? ORDER BY read_date DESC LIMIT 1
    `).get(tenantId, beforeDate);
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload_json) };
  } catch (e) {
    return null;
  }
}

function sectionOf(payload, name) {
  if (!payload) return null;
  if (payload.night_movement && payload.night_movement[name]) {
    return payload.night_movement[name];
  }
  if (name === 'health') return payload.health || null;
  return null;
}

/**
 * Compile the morning read for one tenant (house by default) and upsert it
 * for the compile day. opts:
 *   tenantId, now (Date), dbPath, env, silentMinutes
 *   feeds: test seam to inject a failing section feed; production passes
 *          nothing and the real section functions run.
 * Returns the payload. Never throws for a section failure; throws only if
 * the read itself cannot be stored.
 */
function compileMorningRead(db, opts) {
  const o = opts || {};
  const tenantId = o.tenantId || HOUSE_TENANT_ID;
  const now = o.now || new Date();
  const readDate = iso(now).slice(0, 10);
  const feeds = o.feeds || {};
  const prev = previousRead(db, tenantId, readDate);
  const prevPayload = prev ? prev.payload : null;
  const prevAt = prev ? prev.compiled_at : null;

  const runSection = (name, label, fn) => {
    try {
      return { section: fn(), down: false };
    } catch (e) {
      return {
        section: feedDownSection(label, e, sectionOf(prevPayload, name), prevAt),
        down: true,
        error: String((e && e.message) || e),
        err: e,
      };
    }
  };

  // Morning Numbers sections.
  const numbersStart = new Date();
  const signups = runSection('signups', 'signups',
    () => (feeds.signups || signupsSection)(db, now));
  const warm = runSection('warm_leads', 'warm leads',
    () => (feeds.warmLeads || warmLeadsSection)(db, tenantId, now));
  const ab = runSection('ab_affiliates', 'Armor Bearer affiliates',
    () => (feeds.abAffiliates || abAffiliatesSection)(db, now));
  // Counts table missing but sync state readable: keep the failure
  // line in the section (and therefore in feed_down_lines) instead
  // of losing it behind the generic feed-down line.
  if (ab.down && ab.err && ab.err.sync) {
    Object.assign(ab.section, ab.err.sync);
    if (ab.err.sync.sync_line) ab.section.line += ` ${ab.err.sync.sync_line}`;
  }
  const email = runSection('email', 'email snapshot',
    () => (feeds.email || emailSnapshotSection)(db, tenantId, now));
  // FaithShield users from the Neon pipe snapshot (follow-up chain
  // Step 1). Synchronous snapshot read only; the worker refreshes the
  // snapshot over the network before compiling. Not configured is a
  // plain available:false line, not a feed failure, so it never marks
  // Morning Numbers feed_down and never alarms before the credential
  // exists. A configured pipe whose refresh failed does.
  const faithshield = runSection('faithshield_users', 'FaithShield users',
    () => (feeds.faithshieldUsers || neonPipe.faithshieldUsersSection)(db, now, o.env));
  const numbersDown = [signups, warm, ab, email, faithshield]
    .filter(s => s.down || (s.section && s.section.feed_down)
      // Armor Bearer sync at/past the failure alert threshold is a
      // feed-down morning, same threshold the pull alerts Michael on.
      || (s.section && s.section.sync_alert_due));
  recordRun(db, 'morning_numbers', numbersDown.length ? 'feed_down' : 'ok',
    numbersStart, new Date(),
    { down: numbersDown.map(s => s.error || (s.section && s.section.line) || 'feed down') });

  // Lookers summary.
  const lookersStart = new Date();
  const lookers = runSection('lookers', 'lookers',
    () => (feeds.lookers || lookersSection)(db, now));
  recordRun(db, 'lookers', lookers.down ? 'feed_down' : 'ok',
    lookersStart, new Date(), lookers.down ? { error: lookers.error } : {});

  // Health. Health and the Project Manager are running right now, so their
  // staleness is judged by the outside watcher and the health-lines route,
  // not against the previous cycle inside this compile.
  const healthStart = new Date();
  const health = runSection('health', 'health', () => (feeds.health || healthSection)(db, {
    now, tenantId, dbPath: o.dbPath, env: o.env,
    silentMinutes: o.silentMinutes,
    assumeRunning: ['health', 'project_manager'],
  }));
  // The health agent's own status is whether IT ran. Silent other agents
  // alarm on their own stale rows; marking health feed_down too would
  // double-alarm one root cause in the watcher.
  recordRun(db, 'health', health.down ? 'error' : 'ok',
    healthStart, new Date(),
    health.down ? { error: health.error }
      : { silent_agents: health.section.silent_agents || [] });

  // Decisions open.
  let decisions;
  let decisionsDown = false;
  let decisionsSection = null;
  try {
    decisions = (feeds.decisions || openDecisions)(db, tenantId);
  } catch (e) {
    decisionsDown = true;
    decisions = [];
    decisionsSection = feedDownSection('decisions', e, null, null);
  }

  const nightMovement = {
    signups: signups.section,
    faithshield_users: faithshield.section,
    lookers: lookers.section,
    warm_leads: warm.section,
    ab_affiliates: ab.section,
    email: email.section,
  };

  const feedDownLines = [];
  for (const [name, s] of Object.entries(nightMovement)) {
    if (s.feed_down) feedDownLines.push(s.line);
  }
  if (health.section.feed_down) feedDownLines.push(health.section.line);
  if (decisionsDown) feedDownLines.push(decisionsSection.line);
  // Stale or never-synced feeds are named too, in plain words, so an old
  // number is never read as a live one.
  // Armor Bearer sync failure at/past the alert threshold: the
  // failure line itself is the alarm, and it supersedes the generic
  // stale line (same root cause, plainer words). Below the threshold
  // the failure count rides in the section line only, no alarm here.
  if (ab.section.sync_alert_due && ab.section.sync_line) {
    feedDownLines.push(ab.section.sync_line);
  } else if (ab.section.available && ab.section.stale) {
    feedDownLines.push('Armor Bearer affiliate counts are stale: the sync has not landed inside 30 minutes.');
  }
  if (warm.section.available === false || warm.section.stale) feedDownLines.push(warm.section.line);
  if (email.section.available === false || email.section.stale) feedDownLines.push(email.section.line);
  // Neon stale is named; not-configured is not a failure and stays a
  // plain line in the read only (it must not alarm before the
  // credential exists). Feed-down already landed via the loop above.
  if (faithshield.section.available && faithshield.section.stale
      && !faithshield.section.feed_down) {
    feedDownLines.push(faithshield.section.line);
  }

  const lines = [];
  lines.push(`Morning read for ${readDate}, compiled ${iso(now)}.`);
  for (const s of [signups.section, faithshield.section, lookers.section, warm.section, ab.section, email.section]) {
    if (s.line) lines.push(s.line);
  }
  if (health.section.lines) lines.push(...health.section.lines);
  else if (health.section.line) lines.push(health.section.line);
  lines.push(decisions.length
    ? `Decisions waiting on you: ${decisions.length}. `
      + decisions.slice(0, 5).map(d => d.title).join(' | ')
      + (decisions.length > 5 ? ` | and ${decisions.length - 5} more` : '')
    : 'Decisions waiting on you: none open.');

  const payload = {
    ok: true,
    tenant_id: tenantId,
    read_date: readDate,
    compiled_at: iso(now),
    night_movement: nightMovement,
    health: health.section,
    decisions_open: decisions.slice(0, 100),
    decisions_open_total: decisions.length,
    feed_down_lines: feedDownLines,
    lines,
  };
  if (decisionsDown) payload.decisions_feed_down = decisionsSection;

  const pmStart = new Date();
  db.prepare(`
    INSERT INTO morning_reads (tenant_id, read_date, payload_json, compiled_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (tenant_id, read_date) DO UPDATE SET
      payload_json = excluded.payload_json,
      compiled_at = excluded.compiled_at
  `).run(tenantId, readDate, JSON.stringify(payload), iso(now));
  recordRun(db, 'project_manager', feedDownLines.length ? 'feed_down' : 'ok',
    pmStart, new Date(), { read_date: readDate, feed_down_count: feedDownLines.length });

  return payload;
}

function latestMorningRead(db, tenantId) {
  const row = db.prepare(`
    SELECT read_date, payload_json, compiled_at FROM morning_reads
    WHERE tenant_id = ? ORDER BY read_date DESC LIMIT 1
  `).get(tenantId);
  if (!row) return null;
  let payload;
  try { payload = JSON.parse(row.payload_json); } catch (e) { return null; }
  if (!payload || typeof payload !== 'object') return null;
  return {
    read_date: row.read_date,
    compiled_at: row.compiled_at,
    payload,
  };
}

module.exports = {
  HOUSE_TENANT_ID,
  AGENTS,
  DEFAULT_SILENT_MINUTES,
  silentThresholdMinutes,
  isTestTenantSlug,
  isHumanVisit,
  recordRun,
  lastRuns,
  signupsSection,
  lookersSection,
  warmLeadsSection,
  abAffiliatesSection,
  abSyncFailureState,
  emailSnapshotSection,
  healthSection,
  backupAge,
  openDecisions,
  addDecision,
  setDecisionStatus,
  compileMorningRead,
  latestMorningRead,
};
