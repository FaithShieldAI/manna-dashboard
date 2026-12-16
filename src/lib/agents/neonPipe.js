'use strict';
/**
 * Neon read-only pipe: live FaithShield user counts inside Manna
 * (Michael's order, 2026-12-15; follow-up chain Step 1,
 * FOLLOW-UP-CHAIN-STRUCTURE-2026-12-15).
 *
 * What this is: one aggregate SELECT against the FaithShield Neon
 * database, run server-side inside Manna on its own host through Neon's
 * serverless HTTP SQL API (built-in fetch, no new dependency), stored as
 * a counts-only snapshot in neon_snapshots (migration 044), and read
 * synchronously by the morning read. The worker refreshes it each cycle
 * before compiling; the morning read itself never touches the network.
 *
 * Rules held in code:
 *   - Credential: NEON_READONLY_DATABASE_URL only, read live from the
 *     environment. The value is never logged, never put in an error,
 *     never stored. It must be a read-only role's connection string
 *     (creation SQL is in the handoff report); this code also only ever
 *     sends the one hardcoded SELECT below, asserted SELECT-only before
 *     every send.
 *   - Host + SSL validated before any call: postgres scheme, a
 *     *.neon.tech host, sslmode=require (or verify-ca / verify-full).
 *     Anything else is refused plainly, without echoing the value.
 *   - The counts pipe is aggregate only. No names, no emails, no ids
 *     leave Neon through it: the query returns one row of integers,
 *     the snapshot stores only those integers, and unknown extra
 *     fields in a response are dropped, never stored. The one
 *     exception in this file is fetchFaithshieldUsers() below, the
 *     FaithShield Users (Download Emails) tab Michael ordered
 *     2026-12-15: names/emails go live to the house owner/admin route
 *     only, are stored nowhere, and are logged nowhere.
 *   - Not configured is a plain state, not a failure and never zeros:
 *     { available: false } with a line saying the live count is
 *     unknown. A failed refresh records an agent run (feed_down) and
 *     the section says feed down with the last true counts stamped.
 *     A snapshot older than 60 minutes is stamped stale. Nothing here
 *     can kill the compile or the product: refresh never throws.
 *
 * Count definitions (Dec 6, 2026 backup census basis, so the live line
 * reconciles with 124 accounts / 109 real-looking / 87 talked / 93
 * direct emailable):
 *   - total_users counts every account. Every other user count is on
 *     the real-looking basis: demo.local seeds and house/test domains
 *     (faith.tech, faithshield.ai, d2rm.com, d2rmmedia.com, *.local,
 *     example.*) excluded. Apple sign-in placeholder accounts count as
 *     real people.
 *   - Talked = at least one user-role message in one of their
 *     conversations. First talk = earliest such message.
 *   - Active/returned = last_seen_at inside the window.
 *   - Talked once, not returned = exactly one conversation, first talk
 *     over 7 days ago, and not seen inside 7 days. This is the
 *     follow-up segment count; no list is pulled.
 *   - Entitlement counts are flags in user_entitlements, labelled
 *     entitlement, never paid: the pro flag is not receipt-paid (the
 *     census found 35 pro-active flags and no billing table). Trial =
 *     trial status or a future trial_ends_at; pro = pro plan with
 *     active status and not trial; free = the rest of the real-looking
 *     accounts. The three sum to real_looking_users.
 *   - Direct emailable = distinct effective addresses (display_email
 *     when recorded, else email) of real-looking accounts, valid
 *     shape, excluding Apple relay/placeholder addresses and any
 *     address in blocked_underage_emails. A count only; the addresses
 *     themselves never leave Neon.
 *
 * Schema assumed from the Dec 6 backup: users(id, email, name,
 * created_at, last_seen_at, display_email),
 * conversations(id, created_at, user_id),
 * messages(conversation_id, role, timestamp),
 * user_entitlements(user_id, plan, status, trial_ends_at),
 * blocked_underage_emails(email). Timestamps are compared to now(), so
 * they must be timestamp/timestamptz columns; if a column is not, the
 * query fails and the section reads feed down instead of wrong numbers.
 */

const ENV_NAME = 'NEON_READONLY_DATABASE_URL';
const AGENT_NAME = 'neon_pipe';
const DEFAULT_TIMEOUT_MS = 10000;
const STALE_MS = 60 * 60 * 1000;

// The one and only query this pipe sends. One row, integers only.
const COUNTS_QUERY = `
WITH base AS (
  SELECT u.id, u.created_at, u.last_seen_at,
         lower(btrim(u.email)) AS raw_email,
         lower(btrim(coalesce(nullif(btrim(u.display_email), ''), u.email))) AS eff_email
  FROM users u
),
classified AS (
  SELECT *,
    (raw_email LIKE '%@demo.local' OR raw_email LIKE '%.demo.local'
     OR eff_email LIKE '%@demo.local' OR eff_email LIKE '%.demo.local'
     OR split_part(raw_email, '@', 2) LIKE '%.local'
     OR split_part(raw_email, '@', 2) IN
        ('faith.tech', 'faithshield.ai', 'd2rm.com', 'd2rmmedia.com',
         'example.com', 'example.org', 'example.net')
     OR split_part(eff_email, '@', 2) IN
        ('faith.tech', 'faithshield.ai', 'd2rm.com', 'd2rmmedia.com',
         'example.com', 'example.org', 'example.net')) AS excluded_house_demo
  FROM base
),
real_users AS (SELECT * FROM classified WHERE NOT excluded_house_demo),
talk AS (
  SELECT c.user_id,
         min(m.timestamp) AS first_talk_at,
         count(DISTINCT c.id) AS conversations
  FROM conversations c
  JOIN messages m ON m.conversation_id = c.id AND lower(m.role) = 'user'
  GROUP BY c.user_id
),
ent AS (
  SELECT user_id,
    bool_or(lower(coalesce(status, '')) LIKE 'trial%'
            OR (trial_ends_at IS NOT NULL AND trial_ends_at > now())) AS is_trial,
    bool_or(lower(coalesce(plan, '')) LIKE 'pro%'
            AND lower(coalesce(status, '')) = 'active') AS is_pro
  FROM user_entitlements
  GROUP BY user_id
)
SELECT
  (SELECT count(*) FROM classified)::int AS total_users,
  (SELECT count(*) FROM real_users)::int AS real_looking_users,
  (SELECT count(*) FROM real_users
    WHERE created_at >= now() - interval '24 hours')::int AS signups_24h,
  (SELECT count(*) FROM real_users
    WHERE created_at >= now() - interval '7 days')::int AS signups_7d,
  (SELECT count(*) FROM real_users
    WHERE created_at >= now() - interval '30 days')::int AS signups_30d,
  (SELECT count(*) FROM real_users r JOIN talk t ON t.user_id = r.id)::int
    AS talked_ever,
  (SELECT count(*) FROM real_users r LEFT JOIN talk t ON t.user_id = r.id
    WHERE t.user_id IS NULL)::int AS never_talked,
  (SELECT count(*) FROM real_users r JOIN talk t ON t.user_id = r.id
    WHERE t.first_talk_at >= now() - interval '24 hours')::int AS first_talk_24h,
  (SELECT count(*) FROM real_users r JOIN talk t ON t.user_id = r.id
    WHERE t.first_talk_at >= now() - interval '7 days')::int AS first_talk_7d,
  (SELECT count(*) FROM real_users
    WHERE last_seen_at >= now() - interval '7 days')::int AS active_7d,
  (SELECT count(*) FROM real_users
    WHERE last_seen_at >= now() - interval '30 days')::int AS active_30d,
  (SELECT count(*) FROM real_users r JOIN talk t ON t.user_id = r.id
    WHERE t.conversations = 1
      AND t.first_talk_at < now() - interval '7 days'
      AND (r.last_seen_at IS NULL
           OR r.last_seen_at < now() - interval '7 days'))::int
    AS talked_once_not_returned,
  (SELECT count(*) FROM real_users r LEFT JOIN ent e ON e.user_id = r.id
    WHERE coalesce(e.is_trial, false))::int AS entitlement_trial,
  (SELECT count(*) FROM real_users r LEFT JOIN ent e ON e.user_id = r.id
    WHERE coalesce(e.is_pro, false)
      AND NOT coalesce(e.is_trial, false))::int AS entitlement_pro,
  (SELECT count(DISTINCT eff_email) FROM real_users r
    WHERE eff_email ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'
      AND split_part(eff_email, '@', 2) NOT IN
          ('privaterelay.appleid.com', 'appleid.apple.com')
      AND split_part(eff_email, '@', 2) NOT LIKE '%.privaterelay.appleid.com'
      AND eff_email NOT LIKE '%placeholder%'
      AND NOT EXISTS (SELECT 1 FROM blocked_underage_emails b
                      WHERE lower(btrim(b.email)) = r.eff_email))::int
    AS direct_emailable
`.trim();

const COUNT_FIELDS = [
  'total_users', 'real_looking_users',
  'signups_24h', 'signups_7d', 'signups_30d',
  'talked_ever', 'never_talked', 'first_talk_24h', 'first_talk_7d',
  'active_7d', 'active_30d', 'talked_once_not_returned',
  'entitlement_trial', 'entitlement_pro', 'direct_emailable',
];

function connectionString(env) {
  const v = (env || process.env)[ENV_NAME];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function neonConfigured(env) {
  return connectionString(env) !== null;
}

/**
 * Validate the connection string and derive the Neon HTTP SQL endpoint.
 * Throws a sanitized Error (never containing the value) on any problem.
 * The endpoint host is the connection host with any '-pooler' label
 * suffix removed, per Neon's serverless HTTP API.
 */
function parseConnection(value) {
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    throw new Error(`${ENV_NAME} is set but is not a valid connection string`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${ENV_NAME} must be a postgres connection string`);
  }
  const host = url.hostname.toLowerCase();
  if (!host.endsWith('.neon.tech')) {
    throw new Error(`${ENV_NAME} host is not a neon.tech host; refusing to call it`);
  }
  const sslmode = (url.searchParams.get('sslmode') || '').toLowerCase();
  if (!['require', 'verify-ca', 'verify-full'].includes(sslmode)) {
    throw new Error(`${ENV_NAME} must carry sslmode=require (or verify-ca / verify-full)`);
  }
  if (!url.username || !url.password || !url.pathname || url.pathname === '/') {
    throw new Error(`${ENV_NAME} is missing its user, password, or database name`);
  }
  const endpointHost = host.replace('-pooler.', '.');
  return { endpoint: `https://${endpointHost}/sql` };
}

/** Defense in depth: this pipe sends SELECT-only, asserted per send. */
function assertSelectOnly(query) {
  const q = String(query || '').trim();
  if (!/^(select|with)\b/i.test(q) || q.includes(';')
      || /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do)\b/i.test(q)) {
    throw new Error('neon pipe refused a non-SELECT query');
  }
}

/**
 * Validate one counts row from Neon and keep only the known integer
 * fields. Anything missing, non-numeric, negative, or internally
 * inconsistent is a feed failure, never a stored snapshot: a wrong
 * number in the morning read is worse than a plain feed-down line.
 */
function parseCountsRow(row) {
  if (!row || typeof row !== 'object') {
    throw new Error('Neon counts response had no row');
  }
  const counts = {};
  for (const field of COUNT_FIELDS) {
    const n = Number(row[field]);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`Neon counts response field ${field} was not a count`);
    }
    counts[field] = n;
  }
  const bad = (cond, what) => { if (cond) throw new Error(`Neon counts inconsistent: ${what}`); };
  bad(counts.real_looking_users > counts.total_users, 'real-looking over total');
  bad(counts.talked_ever + counts.never_talked !== counts.real_looking_users,
    'talked plus never-talked is not the real-looking total');
  bad(counts.signups_24h > counts.signups_7d
      || counts.signups_7d > counts.signups_30d
      || counts.signups_30d > counts.real_looking_users, 'signup windows out of order');
  bad(counts.first_talk_24h > counts.first_talk_7d
      || counts.first_talk_7d > counts.talked_ever, 'first-talk windows out of order');
  bad(counts.active_7d > counts.active_30d
      || counts.active_30d > counts.real_looking_users, 'active windows out of order');
  bad(counts.talked_once_not_returned > counts.talked_ever,
    'talked-once segment over talked-ever');
  bad(counts.entitlement_pro + counts.entitlement_trial > counts.real_looking_users,
    'entitlement counts over the real-looking total');
  bad(counts.direct_emailable > counts.real_looking_users,
    'direct emailable over the real-looking total');
  counts.entitlement_free = counts.real_looking_users
    - counts.entitlement_pro - counts.entitlement_trial;
  counts.excluded_demo_house = counts.total_users - counts.real_looking_users;
  return counts;
}

function recordRun(db, status, startedAt, finishedAt, detail) {
  try {
    db.prepare(
      'INSERT INTO agent_runs (agent, status, started_at, finished_at, detail_json) VALUES (?, ?, ?, ?, ?)'
    ).run(AGENT_NAME, status, startedAt.toISOString(), finishedAt.toISOString(),
      JSON.stringify(detail || {}).slice(0, 4000));
  } catch (e) {
    // Recording must never take the product down (plan rule 9).
    // eslint-disable-next-line no-console
    console.error('[agents] could not record neon_pipe run:', e.message);
  }
}

function tableExists(db, name) {
  return !!db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name);
}

function latestSnapshot(db) {
  if (!tableExists(db, 'neon_snapshots')) return null;
  const row = db.prepare(
    'SELECT captured_at, counts_json FROM neon_snapshots ORDER BY id DESC LIMIT 1'
  ).get();
  if (!row) return null;
  let counts;
  try { counts = JSON.parse(row.counts_json); } catch (e) { return null; }
  if (!counts || typeof counts !== 'object') return null;
  return { captured_at: row.captured_at, counts };
}

function latestRun(db) {
  if (!tableExists(db, 'agent_runs')) return null;
  return db.prepare(
    'SELECT status, finished_at, detail_json FROM agent_runs WHERE agent = ? ORDER BY id DESC LIMIT 1'
  ).get(AGENT_NAME) || null;
}

/**
 * One SELECT against Neon over the serverless HTTP SQL API. Shared by
 * the counts snapshot and the FaithShield Users tab so connection
 * validation, timeout, and error sanitizing exist exactly once.
 * Errors never carry the credential, the host, the query, the params,
 * or any row value: label + HTTP status / timeout only.
 */
async function neonQuery(value, { query, params, fetchFn, timeoutMs, label }) {
  const { endpoint } = parseConnection(value);
  assertSelectOnly(query);
  const doFetch = fetchFn || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('no fetch available for the Neon pipe');
  const limitMs = timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  if (timer.unref) timer.unref();
  let res;
  try {
    res = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Neon's HTTP SQL API takes the connection string in this
        // header. It is sent to the validated neon.tech host only
        // and never logged or stored here.
        'Neon-Connection-String': value,
      },
      body: JSON.stringify({ query, params: params || [] }),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && (e.name === 'AbortError' || controller.signal.aborted)) {
      throw new Error(`Neon ${label} request timed out after ${limitMs}ms`);
    }
    // Network errors can carry the endpoint host; keep the message
    // generic so nothing about the credential or host is recorded.
    throw new Error(`Neon ${label} request could not be completed`);
  } finally {
    clearTimeout(timer);
  }
  if (!res || !res.ok) {
    // Status only: a Neon error body can echo query details, and the
    // caller needs the plain fact, not the body.
    throw new Error(`Neon ${label} request failed with HTTP ${res ? res.status : 'no response'}`);
  }
  let body;
  try {
    body = await res.json();
  } catch (e) {
    throw new Error(`Neon ${label} response was not JSON`);
  }
  const rows = body && Array.isArray(body.rows) ? body.rows : null;
  if (!rows) throw new Error(`Neon ${label} response held no rows`);
  return rows;
}

/**
 * Refresh the snapshot from Neon. opts: env, fetchFn (test seam),
 * timeoutMs, now. Returns { ok: true, captured_at, counts } or
 * { ok: false, configured, error } and never throws: a Neon failure is
 * a feed-down line and an agent run record, never a dead compile.
 * When the env is unset it does nothing at all (no run record, so the
 * not-configured state never alarms as silence or failure).
 */
async function refreshNeonSnapshot(db, opts) {
  const o = opts || {};
  const value = connectionString(o.env);
  if (!value) return { ok: false, configured: false, error: 'not_configured' };
  const startedAt = o.now || new Date();
  try {
    const rows = await neonQuery(value, {
      query: COUNTS_QUERY, params: [], fetchFn: o.fetchFn,
      timeoutMs: o.timeoutMs, label: 'counts',
    });
    if (rows.length !== 1) {
      throw new Error('Neon counts response did not hold exactly one row');
    }
    const counts = parseCountsRow(rows[0]);
    const capturedAt = (o.now || new Date()).toISOString();
    db.prepare(
      'INSERT INTO neon_snapshots (captured_at, counts_json) VALUES (?, ?)'
    ).run(capturedAt, JSON.stringify(counts));
    recordRun(db, 'ok', startedAt, new Date(), { captured_at: capturedAt });
    return { ok: true, configured: true, captured_at: capturedAt, counts };
  } catch (e) {
    const error = String((e && e.message) || e);
    recordRun(db, 'feed_down', startedAt, new Date(), { error });
    return { ok: false, configured: true, feed_down: true, error };
  }
}

function countsLine(counts, capturedAt, stale) {
  return `FaithShield users (Neon, read ${capturedAt}): `
    + `${counts.real_looking_users} real-looking accounts `
    + `(${counts.total_users} total including ${counts.excluded_demo_house} demo/house). `
    + `Signups: ${counts.signups_24h} in 24 hours, ${counts.signups_7d} in 7 days, `
    + `${counts.signups_30d} in 30 days. `
    + `Talked ever: ${counts.talked_ever}; never talked: ${counts.never_talked}. `
    + `First talk: ${counts.first_talk_24h} in 24 hours, ${counts.first_talk_7d} in 7 days. `
    + `Active: ${counts.active_7d} in 7 days, ${counts.active_30d} in 30 days. `
    + `Talked once, not returned: ${counts.talked_once_not_returned}. `
    + `Entitlement flags (not receipt-paid): pro ${counts.entitlement_pro}, `
    + `trial ${counts.entitlement_trial}, free ${counts.entitlement_free}. `
    + `Direct emailable: ${counts.direct_emailable}.`
    + (stale ? ' Stale: no Neon snapshot inside 60 minutes.' : '');
}

/**
 * Morning-read section, synchronous, snapshot only (no network in the
 * compile). States, in plain words:
 *   not configured      available:false, live count unknown, no zeros
 *   configured, no snap feed_down, nothing true to show yet
 *   last refresh failed feed_down, last true counts stamped with time
 *   snapshot over 60min available, stale:true, stamped in the line
 *   fresh snapshot      available with the counts
 */
function faithshieldUsersSection(db, now, env) {
  const at = now || new Date();
  if (!neonConfigured(env)) {
    return {
      available: false,
      configured: false,
      line: 'FaithShield users: the Neon pipe is not configured yet, '
        + 'so the live count is unknown (not zero). '
        + 'Last known is the December 6 backup census.',
    };
  }
  const snap = latestSnapshot(db);
  const run = latestRun(db);
  const lastRefreshFailed = run && run.status === 'feed_down'
    && (!snap || run.finished_at > snap.captured_at);
  if (!snap) {
    return {
      available: false,
      configured: true,
      feed_down: true,
      line: 'Feed down: FaithShield users. The Neon pipe is configured '
        + 'but no counts snapshot has landed yet, so none are shown.',
    };
  }
  const ageMs = at.getTime() - new Date(snap.captured_at).getTime();
  const stale = !(ageMs >= 0 && ageMs <= STALE_MS);
  if (lastRefreshFailed) {
    return {
      available: true,
      configured: true,
      feed_down: true,
      stale,
      captured_at: snap.captured_at,
      last_true: snap.counts,
      last_true_at: snap.captured_at,
      line: 'Feed down: FaithShield users. The last Neon refresh failed, '
        + `so these are the last true counts. ${countsLine(snap.counts, snap.captured_at, stale)}`,
    };
  }
  return {
    available: true,
    configured: true,
    stale,
    captured_at: snap.captured_at,
    ...snap.counts,
    line: countsLine(snap.counts, snap.captured_at, stale),
  };
}

/**
 * FaithShield Users tab (Download Emails; Michael's correction
 * 2026-12-15): the emails we have from downloads/users, live from Neon,
 * house owner/admin only (the route gates; this lib only reads).
 * Unlike the counts pipe this DOES return names/emails to the gated
 * caller. It stores nothing, logs nothing, and never puts a name,
 * email, search term, or credential in an error.
 *
 * Same real-looking basis as the counts (demo/house/test excluded), so
 * the tab reconciles with the morning-read line. Effective email =
 * display_email when recorded, else email. Direct emailable uses the
 * counts definition (valid shape, no Apple relay/placeholder, not in
 * blocked_underage_emails).
 *
 * Source/platform, marketing consent, and reminders_enabled are not in
 * the current Neon schema (Dec 6 backup). They are read through
 * to_jsonb(u) ->> 'key', which yields NULL when the column does not
 * exist instead of failing the whole query, so if those columns land
 * later (signup_source/source, signup_platform/platform,
 * marketing_consent, reminders_enabled) the tab picks them up with no
 * code change. Until then: source/platform 'unknown', consent
 * 'not_recorded' (reminders_enabled is a separate flag, never consent),
 * reminders_enabled null. Entitlement plan/status come from
 * user_entitlements and are labelled entitlement, never receipt-paid:
 * there is no billing table proving payment.
 *
 * Returned = last_seen_at more than 24 hours after signup.
 */
const USERS_QUERY = `
WITH base AS (
  SELECT u.id, u.name, u.created_at, u.last_seen_at,
         lower(btrim(u.email)) AS raw_email,
         lower(btrim(coalesce(nullif(btrim(u.display_email), ''), u.email))) AS eff_email,
         to_jsonb(u) AS uj
  FROM users u
),
classified AS (
  SELECT *,
    (raw_email LIKE '%@demo.local' OR raw_email LIKE '%.demo.local'
     OR eff_email LIKE '%@demo.local' OR eff_email LIKE '%.demo.local'
     OR split_part(raw_email, '@', 2) LIKE '%.local'
     OR split_part(raw_email, '@', 2) IN
        ('faith.tech', 'faithshield.ai', 'd2rm.com', 'd2rmmedia.com',
         'example.com', 'example.org', 'example.net')
     OR split_part(eff_email, '@', 2) IN
        ('faith.tech', 'faithshield.ai', 'd2rm.com', 'd2rmmedia.com',
         'example.com', 'example.org', 'example.net')) AS excluded_house_demo
  FROM base
),
real_users AS (SELECT * FROM classified WHERE NOT excluded_house_demo),
talk AS (
  SELECT c.user_id,
         min(m.timestamp) AS first_talk_at,
         count(DISTINCT c.id) AS conversations
  FROM conversations c
  JOIN messages m ON m.conversation_id = c.id AND lower(m.role) = 'user'
  GROUP BY c.user_id
),
ent AS (
  SELECT user_id,
    string_agg(DISTINCT lower(btrim(plan)), ',') AS plans,
    string_agg(DISTINCT lower(btrim(status)), ',') AS statuses,
    bool_or(lower(coalesce(status, '')) LIKE 'trial%'
            OR (trial_ends_at IS NOT NULL AND trial_ends_at > now())) AS is_trial,
    bool_or(lower(coalesce(plan, '')) LIKE 'pro%'
            AND lower(coalesce(status, '')) = 'active') AS is_pro
  FROM user_entitlements
  GROUP BY user_id
),
filtered AS (
  SELECT r.id, r.name, r.eff_email, r.created_at, r.last_seen_at,
         coalesce(nullif(btrim(r.uj ->> 'signup_source'), ''),
                  nullif(btrim(r.uj ->> 'source'), '')) AS source,
         coalesce(nullif(btrim(r.uj ->> 'signup_platform'), ''),
                  nullif(btrim(r.uj ->> 'platform'), '')) AS platform,
         (r.uj ->> 'marketing_consent') AS marketing_consent,
         (r.uj ->> 'reminders_enabled') AS reminders_enabled,
         t.first_talk_at,
         coalesce(t.conversations, 0) AS conversations,
         e.plans AS entitlement_plans,
         e.statuses AS entitlement_statuses,
         coalesce(e.is_trial, false) AS entitlement_is_trial,
         coalesce(e.is_pro, false) AS entitlement_is_pro,
         (r.last_seen_at IS NOT NULL AND r.created_at IS NOT NULL
          AND r.last_seen_at > r.created_at + interval '24 hours') AS returned,
         (r.eff_email ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'
          AND split_part(r.eff_email, '@', 2) NOT IN
              ('privaterelay.appleid.com', 'appleid.apple.com')
          AND split_part(r.eff_email, '@', 2) NOT LIKE '%.privaterelay.appleid.com'
          AND r.eff_email NOT LIKE '%placeholder%'
          AND NOT EXISTS (SELECT 1 FROM blocked_underage_emails b
                          WHERE lower(btrim(b.email)) = r.eff_email)) AS direct_emailable
  FROM real_users r
  LEFT JOIN talk t ON t.user_id = r.id
  LEFT JOIN ent e ON e.user_id = r.id
  WHERE ($1::text = ''
         OR r.name ILIKE $2::text ESCAPE '\\'
         OR r.eff_email ILIKE $2::text ESCAPE '\\'
         OR r.raw_email ILIKE $2::text ESCAPE '\\')
)
SELECT *,
       count(*) OVER ()::int AS total_count,
       coalesce(sum(CASE WHEN direct_emailable THEN 1 ELSE 0 END)
                OVER (), 0)::int AS direct_emailable_count
FROM filtered
ORDER BY created_at DESC NULLS LAST, id DESC
LIMIT $3::int OFFSET $4::int
`.trim();

const USERS_DEFAULT_LIMIT = 50;
const USERS_MAX_LIMIT = 100;
const USERS_MAX_OFFSET = 100000;
const USERS_MAX_Q = 100;

function clampUsersPage(opts) {
  const o = opts || {};
  const q = typeof o.q === 'string' ? o.q.trim().slice(0, USERS_MAX_Q) : '';
  let limit = parseInt(o.limit, 10);
  if (!Number.isInteger(limit) || limit < 1) limit = USERS_DEFAULT_LIMIT;
  limit = Math.min(limit, USERS_MAX_LIMIT);
  let offset = parseInt(o.offset, 10);
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  offset = Math.min(offset, USERS_MAX_OFFSET);
  return { q, limit, offset };
}

function asBool(v) {
  if (v === true || v === false) return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', 't', 'yes', '1'].includes(s)) return true;
    if (['false', 'f', 'no', '0'].includes(s)) return false;
  }
  return null;
}

function asText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max || 320) : null;
}

function asIso(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Map one Neon row to the tab shape. Unknown fields are dropped. */
function mapUserRow(row) {
  const r = row && typeof row === 'object' ? row : {};
  const consentRaw = asBool(r.marketing_consent);
  const plan = asText(r.entitlement_plans, 100);
  const status = asText(r.entitlement_statuses, 100);
  return {
    name: asText(r.name, 200),
    email: asText(r.eff_email, 320),
    signup_at: asIso(r.created_at),
    source: asText(r.source, 100) || 'unknown',
    platform: asText(r.platform, 100) || 'unknown',
    talked: Boolean(r.first_talk_at),
    first_talk_at: asIso(r.first_talk_at),
    conversations: Number.isInteger(Number(r.conversations))
      ? Number(r.conversations) : 0,
    last_seen_at: asIso(r.last_seen_at),
    returned: asBool(r.returned) === true,
    // No marketing consent is recorded in the current schema; an
    // unrecognized/absent value stays 'not_recorded', never assumed.
    consent: consentRaw === true ? 'consented'
      : consentRaw === false ? 'declined' : 'not_recorded',
    reminders_enabled: asBool(r.reminders_enabled),
    entitlement: {
      plan,
      status,
      is_trial: asBool(r.entitlement_is_trial) === true,
      is_pro: asBool(r.entitlement_is_pro) === true,
      // Entitlement flag only. Never a receipt-paid claim.
      label: plan ? `${plan} / ${status || 'unknown status'}` : 'none recorded',
    },
    direct_emailable: asBool(r.direct_emailable) === true,
    follow_up: { state: 'none', queued_count: 0, sent_count: 0, last_sent_at: null, dead_reason: null },
  };
}

/**
 * Live page of FaithShield users. opts: env, fetchFn (test seam),
 * timeoutMs, q, limit, offset. Never throws and never logs: returns
 * { ok:false, configured:false } / { ok:false, feed_down:true, error }
 * / { ok:true, users, total, direct_emailable_matching, limit, offset,
 * fetched_at }. No placeholder rows on any failure.
 */
async function fetchFaithshieldUsers(opts) {
  const o = opts || {};
  const value = connectionString(o.env);
  if (!value) return { ok: false, configured: false, error: 'not_configured' };
  const { q, limit, offset } = clampUsersPage(o);
  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  try {
    const rows = await neonQuery(value, {
      query: USERS_QUERY,
      params: [q, pattern, limit, offset],
      fetchFn: o.fetchFn,
      timeoutMs: o.timeoutMs,
      label: 'users',
    });
    const users = rows.map(mapUserRow);
    let total = rows.length ? Number(rows[0].total_count) : 0;
    let direct = rows.length ? Number(rows[0].direct_emailable_count) : 0;
    if (!rows.length && offset > 0) {
      // Window counts ride on returned rows, so a page past the end
      // would read total 0. One counts-only re-read keeps it true.
      const head = await neonQuery(value, {
        query: USERS_QUERY,
        params: [q, pattern, 1, 0],
        fetchFn: o.fetchFn,
        timeoutMs: o.timeoutMs,
        label: 'users',
      });
      total = head.length ? Number(head[0].total_count) : 0;
      direct = head.length ? Number(head[0].direct_emailable_count) : 0;
    }
    if (!Number.isInteger(total) || total < 0
        || !Number.isInteger(direct) || direct < 0 || direct > total) {
      throw new Error('Neon users response counts were not counts');
    }
    return {
      ok: true,
      configured: true,
      users,
      total,
      direct_emailable_matching: direct,
      limit,
      offset,
      fetched_at: new Date().toISOString(),
    };
  } catch (e) {
    return {
      ok: false, configured: true, feed_down: true,
      error: String((e && e.message) || e),
    };
  }
}

/**
 * Join Manna follow-up state (SES wire, migration 045) onto a page of
 * users by effective email. Precedence: dead-listed (forever) over
 * queued/sending over sent over none. Missing SES tables read as
 * 'none', never an error that hides the users. Mutates and returns
 * the users array. No addresses are logged.
 */
function joinFollowUpState(db, users) {
  const emails = [...new Set((users || [])
    .map(u => (u && typeof u.email === 'string' ? u.email.toLowerCase() : null))
    .filter(Boolean))];
  if (!emails.length) return users;
  const marks = emails.map(() => '?').join(',');
  const byEmail = new Map();
  const entry = (email) => {
    if (!byEmail.has(email)) {
      byEmail.set(email, {
        state: 'none', queued_count: 0, sent_count: 0,
        last_sent_at: null, dead_reason: null,
      });
    }
    return byEmail.get(email);
  };
  if (tableExists(db, 'ses_outbox')) {
    const rows = db.prepare(`
      SELECT to_email, status, COUNT(*) AS n, MAX(sent_at) AS last_sent_at
      FROM ses_outbox WHERE to_email IN (${marks})
      GROUP BY to_email, status
    `).all(...emails);
    for (const r of rows) {
      const e = entry(String(r.to_email).toLowerCase());
      if (r.status === 'queued' || r.status === 'sending') e.queued_count += Number(r.n);
      if (r.status === 'sent') {
        e.sent_count += Number(r.n);
        if (r.last_sent_at && (!e.last_sent_at || r.last_sent_at > e.last_sent_at)) {
          e.last_sent_at = r.last_sent_at;
        }
      }
    }
  }
  if (tableExists(db, 'email_dead_list')) {
    const rows = db.prepare(`
      SELECT email, reason FROM email_dead_list WHERE email IN (${marks})
    `).all(...emails);
    for (const r of rows) {
      entry(String(r.email).toLowerCase()).dead_reason = r.reason || 'manual';
    }
  }
  for (const u of users) {
    if (!u || typeof u.email !== 'string') continue;
    const e = byEmail.get(u.email.toLowerCase());
    if (!e) continue;
    e.state = e.dead_reason ? 'dead-listed'
      : e.queued_count > 0 ? 'queued'
        : e.sent_count > 0 ? 'sent' : 'none';
    u.follow_up = e;
  }
  return users;
}

module.exports = {
  ENV_NAME,
  AGENT_NAME,
  STALE_MS,
  COUNTS_QUERY,
  COUNT_FIELDS,
  USERS_QUERY,
  USERS_DEFAULT_LIMIT,
  USERS_MAX_LIMIT,
  neonConfigured,
  parseConnection,
  assertSelectOnly,
  parseCountsRow,
  refreshNeonSnapshot,
  latestSnapshot,
  faithshieldUsersSection,
  clampUsersPage,
  mapUserRow,
  fetchFaithshieldUsers,
  joinFollowUpState,
};
