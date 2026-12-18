'use strict';
/**
 * Sign-up alert backstop, inside Manna (2026-12-17).
 *
 * The instant alert already lives in POST /api/auth/register: a real
 * registration emails michael@faithshield.ai at once, and Michael
 * writes to each sign-up personally. This module replaces the Muse
 * cron manna-signup-watch (every 30 minutes, 48 agent runs a day),
 * which re-read backup snapshots as a backstop. The backstop now runs
 * on Manna's own agent-team timer against Manna's own tables.
 *
 * Dedupe (signup_alert_state, migration 049): the instant path records
 * its outcome (sent / stubbed). The backstop only acts on:
 *   - a real user with no state row, older than GRACE_MS (the instant
 *     path had its chance and left no record), or
 *   - a row stuck at stubbed (no working mail pipe when they signed
 *     up), retried only once a real pipe is configured.
 * First gated run seeds, so turning it on never floods Michael with
 * history. Seeding is keyed to its own marker row
 * (signup_alert_backstop_state, migration 049), never to the absence
 * of signup_alert_state rows: the instant path writes those rows
 * while the gate is still off, and an earlier draft that seeded only
 * when no state row existed skipped seeding entirely in that case,
 * then alerted every old user when the gate flipped (Claude check,
 * reproduced 40 of 40). The marker records a cutoff user id (the
 * highest existing user past the grace window); the backstop never
 * alerts or queues anyone at or below the cutoff, including old
 * stubbed rows, so old users are not queued while mail is stubbed
 * either. A user still inside the grace window at seeding sits above
 * the cutoff, so a genuinely new sign-up whose instant alert failed
 * is still caught. House walk/test tenants never alert, same slug
 * rule as the instant path.
 *
 * Honest mail state: while SES identity/DNS/production access are
 * still owed, mailer.sendMail falls to the stub and reports
 * stubbed=true. A stubbed alert is recorded as owed, never as sent.
 * The alert is a pure notification to Michael; nothing here ever
 * writes to the new sign-up.
 *
 * Gate: SIGNUP_ALERT_BACKSTOP=1, default OFF. Deploying changes
 * nothing until Michael flips it.
 *
 * Red team 2026-12-17: a marker with a NULL/non-integer cutoff (an
 * earlier-draft schema or a restore) re-seeds instead of flooding;
 * a reused user id (deleted highest-id user, id not AUTOINCREMENT)
 * created after seeding alerts despite sitting at/below the cutoff,
 * and a state row older than the user is the previous occupant's,
 * never this sign-up's; each alert is claimed compare-and-swap
 * before sending so concurrent passes cannot double-alert; one
 * poison user never blocks the rest; sends cap per pass.
 */
const GRACE_MS = 5 * 60 * 1000;
const ALERT_TO = 'michael@faithshield.ai';
// One pass sends at most this many alerts; the rest stay owed and are
// counted pending for the next cycle, so a backlog accumulated while
// mail was stubbed (or the gate was off) cannot block the agent cycle
// (and the morning-read compile behind it) on hundreds of sends.
const MAX_ALERTS_PER_RUN = 100;

function backstopEnabled(env) {
  return String((env || process.env).SIGNUP_ALERT_BACKSTOP || '').trim() === '1';
}

function isTestSlug(slug) {
  // Lowercased, matching phase1.js isTestTenantSlug: slugify() writes
  // lowercase, but a seeded/restored tenant can carry 'Walk-Org', and
  // a walk tenant must never alert whatever its case.
  return String(slug || '').toLowerCase().split('-')
    .some((seg) => seg === 'walk' || seg === 'walkthrough');
}

/**
 * Parse a stored timestamp to epoch ms, NaN when unreadable. SQLite
 * 'YYYY-MM-DD HH:MM:SS' (no T/Z) is UTC in this schema; Date.parse
 * would read it as local time and skew the grace window by the host
 * timezone, so normalize that shape before parsing.
 */
function parseTimeMs(value) {
  if (typeof value !== 'string') return NaN;
  const m = value.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
  return Date.parse(m ? `${m[1]}T${m[2]}Z` : value);
}

function sesReady(mailer) {
  try {
    return typeof mailer.isSesConfigured === 'function' && !!mailer.isSesConfigured();
  } catch (e) {
    return false; // a broken config probe means no proven pipe, never a crash
  }
}

/**
 * Belt and braces for a DB that applied an earlier draft of migration
 * 049 (or has not applied it yet): both state tables and every column
 * this module reads must exist, or the users query fails and the
 * backstop silently skips every cycle forever. Added columns default
 * to the no-flood side ('seen' / NULL cutoff, which the marker check
 * below treats as unseeded and re-seeds).
 */
function ensureBackstopSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS signup_alert_state (
    user_id INTEGER PRIMARY KEY CHECK (user_id > 0),
    status TEXT NOT NULL CHECK (status IN ('sent', 'stubbed', 'seen')),
    source TEXT NOT NULL CHECK (source IN ('instant', 'backstop', 'seed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS signup_alert_backstop_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seeded_at TEXT NOT NULL,
    cutoff_user_id INTEGER NOT NULL DEFAULT 0 CHECK (cutoff_user_id >= 0)
  )`);
  const addMissing = (table, columns) => {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    for (const [name, ddl] of columns) {
      if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
  };
  addMissing('signup_alert_state', [
    ['status', "TEXT NOT NULL DEFAULT 'seen'"],
    ['source', "TEXT NOT NULL DEFAULT 'seed'"],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', "TEXT NOT NULL DEFAULT ''"],
  ]);
  addMissing('signup_alert_backstop_state', [
    ['seeded_at', 'TEXT'],
    ['cutoff_user_id', 'INTEGER'],
  ]);
}

/** Record the instant path outcome. Best effort, never throws. */
function recordInstantAlert(db, userId, result) {
  try {
    const status = result && result.ok && !result.stubbed ? 'sent' : 'stubbed';
    // Stale-row guard: users.id is not AUTOINCREMENT, so a deleted
    // highest-id user's id is reused by the next sign-up, inheriting
    // the old occupant's state row. A row last touched before this
    // user was created belongs to that previous occupant: its 'sent'
    // must not suppress this user's alert, so overwrite outright.
    let stale = false;
    try {
      const row = db.prepare(`
        SELECT s.status AS state_status, s.source AS state_source,
               s.updated_at AS state_updated_at, u.created_at AS user_created_at
        FROM signup_alert_state s LEFT JOIN users u ON u.id = s.user_id
        WHERE s.user_id = ?
      `).get(userId);
      if (row) {
        const stateMs = parseTimeMs(row.state_updated_at);
        const userMs = parseTimeMs(row.user_created_at);
        // This call IS the instant record for a just-registered user,
        // so an existing 'seed'/'instant' row cannot be this user's
        // outcome (it is a previous occupant's, or a seeding 'seen'
        // that landed during the grace window). A 'backstop' row can
        // be this user's (instant send hung past grace) and keeps the
        // preserve-sent rule below.
        stale = row.state_source === 'seed' || row.state_source === 'instant'
          || (Number.isFinite(stateMs) && Number.isFinite(userMs) && stateMs < userMs);
      }
    } catch (e) { /* no state table yet; the insert below decides */ }
    if (stale) {
      db.prepare(`
        INSERT INTO signup_alert_state (user_id, status, source, attempts, updated_at)
        VALUES (?, ?, 'instant', 1, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          status = excluded.status, source = 'instant', attempts = 1,
          updated_at = excluded.updated_at
      `).run(userId, status, new Date().toISOString());
      return;
    }
    db.prepare(`
      INSERT INTO signup_alert_state (user_id, status, source, attempts, updated_at)
      VALUES (?, ?, 'instant', 1, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        status = CASE WHEN signup_alert_state.status = 'sent'
                      THEN 'sent' ELSE excluded.status END,
        attempts = signup_alert_state.attempts + 1,
        updated_at = excluded.updated_at
    `).run(userId, status, new Date().toISOString());
  } catch (e) { /* pre-migration-049 DB */ }
}

function alertText(db, user, tenant) {
  // Attribution is decoration: a missing signup_events/site_visits
  // table must degrade the text, never poison the pass and block
  // every alert behind this user.
  let ev = null;
  let pages = [];
  let pageCount = 0;
  try {
    ev = db.prepare(
      'SELECT referrer, landing_path, session_id FROM signup_events WHERE user_id = ? ORDER BY id ASC LIMIT 1'
    ).get(user.id);
    if (ev && ev.session_id) {
      const rows = db.prepare(
        'SELECT path FROM site_visits WHERE session_id = ? ORDER BY id ASC'
      ).all(ev.session_id);
      pageCount = rows.length;
      for (const r of rows) {
        if (r.path && pages[pages.length - 1] !== r.path) pages.push(r.path);
      }
    }
  } catch (e) { ev = null; pages = []; pageCount = 0; }
  const who = user.display_name || user.email;
  const lines = [
    `New Manna sign-up: ${who}, ${user.email}`,
    `Company: ${tenant ? tenant.name : 'unknown'}, plan ${tenant ? tenant.plan : 'unknown'}`,
    `When: ${user.created_at}`,
    `Came from: ${(ev && ev.referrer) || 'direct / not recorded'}`,
    pages.length
      ? `Pages read before signing up (${pageCount}): ${pages.slice(0, 12).join(', ')}`
      : 'Pages read before signing up: none recorded for this session',
    '',
    `Reach back out at: ${user.email}`,
    '(Backstop alert: the instant alert left no sent record.)',
  ];
  return { subject: `New Manna sign-up: ${who}`, text: lines.join('\n') };
}

/**
 * One backstop pass. opts: db, env, mailer (test seam), nowMs.
 * Returns { seeded, alerted, stubbed, pending, errors } counts (the
 * seeding pass also carries cutoffUserId). Never throws on a single
 * user; an unreadable state schema returns { skipped }.
 */
async function runSignupAlertBackstop(opts) {
  const o = opts || {};
  if (!o.force && !backstopEnabled(o.env)) return { skipped: true, reason: 'gated_off' };
  const db = o.db || require('../db').db;
  const mailer = o.mailer || require('./mailer');
  const nowMs = o.nowMs != null ? o.nowMs : Date.now();
  const out = { seeded: 0, alerted: 0, stubbed: 0, pending: 0, errors: 0 };
  let users;
  let marker;
  try {
    ensureBackstopSchema(db);
    users = db.prepare(`
      SELECT u.id, u.tenant_id, u.email, u.display_name, u.created_at,
             t.name AS tenant_name, t.slug AS tenant_slug, t.plan AS tenant_plan,
             s.user_id AS alert_user_id, s.status AS alert_status,
             s.attempts AS alert_attempts,
             s.updated_at AS alert_updated_at,
             s.source AS alert_source
      FROM users u
      LEFT JOIN tenants t ON t.id = u.tenant_id
      LEFT JOIN signup_alert_state s ON s.user_id = u.id
      ORDER BY u.id ASC
    `).all();
    marker = db.prepare(
      'SELECT seeded_at, cutoff_user_id FROM signup_alert_backstop_state WHERE id = 1'
    ).get();
  } catch (e) {
    return { skipped: true, reason: 'no_state_table' };
  }

  // Seeding marker: its own table, so instant-path rows in
  // signup_alert_state can never satisfy or skip it. A marker whose
  // cutoff is not a non-negative integer (NULL/text/negative from an
  // earlier-draft schema or a restore) is not a marker at all:
  // trusting it made `u.id <= null` false for everyone and flooded
  // every old user (red team, reproduced). Re-seed instead; the
  // no-flood side wins over any owed alert the corrupt marker can no
  // longer prove. A valid cutoff with an unreadable seeded_at keeps
  // the cutoff and repairs the stamp.
  const cutoffValid = marker
    && Number.isInteger(marker.cutoff_user_id) && marker.cutoff_user_id >= 0;
  if (!marker || !cutoffValid) {
    // Cutoff: highest existing user already past the grace window.
    // Users younger than that are genuinely new; they stay above the
    // cutoff and the normal rules below catch them if the instant
    // path left no sent record. An unreadable created_at cannot
    // prove youth, so it counts as past grace here (and as past
    // grace in the normal pass): otherwise that user sits above the
    // cutoff with NaN age and never alerts, ever.
    let cutoff = 0;
    for (const u of users) {
      const createdMs = parseTimeMs(u.created_at);
      const pastGrace = !Number.isFinite(createdMs) || nowMs - createdMs > GRACE_MS;
      if (pastGrace && u.id > cutoff) cutoff = u.id;
    }
    const now = new Date(nowMs).toISOString();
    if (!marker) {
      // INSERT OR IGNORE + re-read: a concurrent first run in another
      // process may win; its cutoff is then the one seeded against.
      db.prepare(`
        INSERT OR IGNORE INTO signup_alert_backstop_state (id, seeded_at, cutoff_user_id)
        VALUES (1, ?, ?)
      `).run(now, cutoff);
      marker = db.prepare(
        'SELECT seeded_at, cutoff_user_id FROM signup_alert_backstop_state WHERE id = 1'
      ).get();
      if (!marker || !Number.isInteger(marker.cutoff_user_id)
          || marker.cutoff_user_id < 0) {
        return { skipped: true, reason: 'no_state_table' };
      }
    } else {
      db.prepare(
        'UPDATE signup_alert_backstop_state SET seeded_at = ?, cutoff_user_id = ? WHERE id = 1'
      ).run(now, cutoff);
      marker = { seeded_at: now, cutoff_user_id: cutoff };
      out.reseeded = true;
    }
    const ins = db.prepare(`
      INSERT OR IGNORE INTO signup_alert_state (user_id, status, source, attempts, updated_at)
      VALUES (?, 'seen', 'seed', 0, ?)
    `);
    for (const u of users) {
      if (u.id > marker.cutoff_user_id) continue;
      // A user still inside the grace window at seeding is genuinely
      // new even when a higher old id puts them at/below the cutoff
      // (reused id): never stamp them 'seen'.
      const createdMs = parseTimeMs(u.created_at);
      if (Number.isFinite(createdMs) && nowMs - createdMs <= GRACE_MS) continue;
      const r = ins.run(u.id, now);
      if (r.changes > 0) out.seeded += 1;
    }
    out.cutoffUserId = marker.cutoff_user_id;
    return out;
  }
  let seededMs = parseTimeMs(marker.seeded_at);
  if (!Number.isFinite(seededMs)) {
    seededMs = nowMs;
    try {
      db.prepare(
        'UPDATE signup_alert_backstop_state SET seeded_at = ? WHERE id = 1'
      ).run(new Date(nowMs).toISOString());
    } catch (e) { /* cutoff still protects; stamp repair is best effort */ }
  }

  const pipeReady = sesReady(mailer);
  let sends = 0;
  for (const u of users) {
    try {
      const createdMs = parseTimeMs(u.created_at);
      // At or below the seeding cutoff: existed before the backstop
      // first ran. Never alerted, never queued, whatever their state
      // row says (an old stubbed row stays unqueued while mail is
      // stubbed, and stays unalerted after a pipe exists). Exception:
      // id reuse. users.id is not AUTOINCREMENT, so a sign-up after
      // the highest-id user was deleted reuses an id at/below the
      // cutoff; created after seeding proves this occupant is new.
      const stateMs = parseTimeMs(u.alert_updated_at);
      // Exceptions: created inside the grace window before seeding
      // (or after it) is genuinely new whatever the id; a stubbed
      // row touched after seeding at/below the cutoff can only be a
      // new registration's instant record on a reused id (the
      // backstop itself never touches below-cutoff rows).
      const youngAtSeed = Number.isFinite(createdMs)
        && createdMs > seededMs - GRACE_MS;
      const stubbedAfterSeed = u.alert_status === 'stubbed'
        && Number.isFinite(stateMs) && stateMs > seededMs;
      if (u.id <= marker.cutoff_user_id && !youngAtSeed && !stubbedAfterSeed) continue;
      if (isTestSlug(u.tenant_slug)) continue;
      // A state row last touched before this user was created belongs
      // to a previous occupant of a reused id (see above); ignore it.
      // A 'seen' stamp on a user who was young at seeding likewise
      // cannot be a legitimate seed decision for this occupant.
      let status = u.alert_status;
      if (status && Number.isFinite(stateMs) && Number.isFinite(createdMs)
          && stateMs < createdMs) {
        status = null;
      }
      if (status === 'seen' && youngAtSeed) status = null;
      if (status === 'sent' || status === 'seen') continue;
      // Claim lease: a backstop-sourced stubbed row touched inside
      // the grace window is another pass's in-flight claim (or a
      // just-completed stubbed attempt); retrying it now is how
      // concurrent passes double-alert. It stays owed and retries
      // on a later cycle. Instant-sourced stubbed rows have no
      // lease: a pipe appearing retries them at once.
      if (status === 'stubbed' && u.alert_source === 'backstop'
          && Number.isFinite(stateMs)
          && stateMs <= nowMs + GRACE_MS && nowMs - stateMs < GRACE_MS) {
        out.pending += 1;
        continue;
      }
      const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : Infinity;
      if (!status && !(ageMs > GRACE_MS)) continue; // instant path still has its chance
      if (status === 'stubbed' && !pipeReady) { out.pending += 1; continue; }
      if (sends >= MAX_ALERTS_PER_RUN) { out.pending += 1; continue; }

      // Claim before sending, compare-and-swap on the row as read, so
      // two concurrent passes (or a second instance) cannot both
      // alert the same sign-up: only the claim winner sends. A crash
      // after claiming leaves 'stubbed', which is owed and retried
      // once a pipe exists, never lost and never marked sent.
      const claimAt = new Date(nowMs).toISOString();
      let claimed = false;
      let claimAttempts = 1;
      if (u.alert_user_id == null) {
        const r = db.prepare(`
          INSERT OR IGNORE INTO signup_alert_state (user_id, status, source, attempts, updated_at)
          VALUES (?, 'stubbed', 'backstop', 1, ?)
        `).run(u.id, claimAt);
        claimed = r.changes > 0;
      } else {
        // CAS on the row exactly as read (NULL status/attempts from an
        // earlier-draft schema included, via IS).
        claimAttempts = (Number.isInteger(u.alert_attempts) ? u.alert_attempts : 0) + 1;
        const r = db.prepare(`
          UPDATE signup_alert_state
          SET status = 'stubbed', source = 'backstop', attempts = ?, updated_at = ?
          WHERE user_id = ? AND status IS ? AND attempts IS ?
        `).run(claimAttempts, claimAt, u.id, u.alert_status, u.alert_attempts);
        claimed = r.changes > 0;
      }
      if (!claimed) continue; // another pass owns this alert

      sends += 1;
      const tenant = { name: u.tenant_name, plan: u.tenant_plan };
      const { subject, text } = alertText(db, u, tenant);
      let result;
      try {
        result = await mailer.sendMail({
          to: ALERT_TO, subject, text,
          campaign: 'signup-alert', templateKey: 'signup-alert',
        });
      } catch (e) {
        result = { ok: false, stubbed: true };
      }
      const finalStatus = result && result.ok && !result.stubbed ? 'sent' : 'stubbed';
      // Complete only our own claim: if the instant path recorded a
      // real send while ours was in flight, its 'sent' stands and a
      // stubbed backstop result must not overwrite it into a retry.
      db.prepare(`
        UPDATE signup_alert_state SET status = ?, updated_at = ?
        WHERE user_id = ? AND status = 'stubbed' AND attempts = ?
      `).run(finalStatus, new Date(nowMs).toISOString(), u.id, claimAttempts);
      if (finalStatus === 'sent') out.alerted += 1; else out.stubbed += 1;
    } catch (e) {
      // One poison user (bad row, DB hiccup) never blocks the rest.
      out.errors += 1;
    }
  }
  return out;
}

module.exports = {
  runSignupAlertBackstop, recordInstantAlert, backstopEnabled,
  isTestSlug, GRACE_MS, ALERT_TO, MAX_ALERTS_PER_RUN,
};
