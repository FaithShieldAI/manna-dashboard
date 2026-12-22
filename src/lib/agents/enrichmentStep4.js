'use strict';
// Step 4: enrichment after collection, server-side inside Manna only.
// Plan rule: kept leads only, inside the same spend cap. Reuses the
// existing $0-AI site enrichment (collectors/aisearch enrichSite: web
// fetch of the site + contact/about pages, email extraction, site name
// from the page title; no model is called on this path). It does NOT
// reuse aisearch collect()/parseQuery(), which can call a model.
// Honest limit: a pooled contact stores only an email, so the only
// site we can check is that email's own domain. Freemail domains have
// no site to check and stay unknown. enrichSite returns a name only
// when a fetched page also yields a public email; otherwise unknown
// stays unknown. No outside verification service. Nothing is sent,
// posted, or contacted. Counts only in logs/audit: addresses live
// only in automation_pool_contacts, never in audit detail.
const dns = require('node:dns');
const net = require('node:net');
const A = require('./automationStepA');
const C = require('./collectorStep3');
const T = require('./tenantAgentsStep7');
const { enrichSite } = require('../collectors/aisearch');
const { sleep } = require('../collectors/common');
const BATCH = 25; // per job per day, under the daily ceiling
const SITE_DELAY_MS = 700; // polite, same order as aisearch site delay
const FREEMAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com',
  'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
  'gmx.com', 'mail.com', 'yandex.com', 'zoho.com']);

// --- SSRF guard (v2, Claude red team) -------------------------------------
// The domain comes from collected email addresses: a planted address
// like x@127.0.0.1 or x@metadata.google.internal must never make
// Manna's server fetch an internal address, and a public site must
// not bounce us to one by redirect. Rules, before ANY fetch and on
// every redirect hop: no IP-literal hosts, no single-label names, no
// .internal/.local/.localdomain/.localhost, resolve the host and
// refuse if ANY answer is private/loopback/link-local/reserved,
// manual redirects only, max 3 hops, http/https and ports 80/443
// only, no URL credentials. Blocked counts gated skipped_unsafe_host.
// Step 7 hardening: the checked IP is PINNED for the connect (custom
// lookup returning only the checked address, Host header + TLS SNI
// set to the real hostname), closing the DNS-rebinding window
// between check and connect. The opts.fetch test seam bypasses
// pinning by design; production passes no fetch, so it pins.
const BLOCKED_SUFFIXES = ['.internal', '.local', '.localdomain', '.localhost'];
const MAX_REDIRECTS = 3;
function isBlockedIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  const kind = net.isIP(s);
  if (kind === 4) {
    const [a, b, c] = s.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || // this-net, private, loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT shared space
      (a === 169 && b === 254) || // link-local (cloud metadata)
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF special / TEST-NET-1
      (a === 192 && b === 88 && c === 99) || // deprecated 6to4 relay
      (a === 192 && b === 168) || // private
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3
      a >= 224; // multicast + reserved + broadcast
  }
  if (kind === 6) {
    if (s === '::' || s === '::1') return true; // unspecified, loopback
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]); // v4-mapped: judge the v4
    const head = parseInt(s.split(':')[0] || '0', 16);
    return (head & 0xfe00) === 0xfc00 || // fc00::/7 unique-local
      (head & 0xffc0) === 0xfe80 || // fe80::/10 link-local
      (head & 0xff00) === 0xff00 || // ff00::/8 multicast
      s.startsWith('2001:db8:') || s === '2001:db8::'; // documentation
  }
  return true; // not an IP at all: never fetch it as one
}
// Host-shape check, no DNS. True = unsafe, do not fetch.
function unsafeHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!h || h.length > 253) return true;
  if (net.isIP(h)) return true; // IP literal, v4 or v6, public or not
  if (!h.includes('.')) return true; // single label: localhost, intranet
  if (h === 'localhost' || BLOCKED_SUFFIXES.some(sfx => h.endsWith(sfx))) return true;
  const labels = h.split('.');
  // Every label a plain DNS label; numeric/hex TLD kills 0177.0.0.1,
  // 2130706433-style and 0x7f000001-style encodings that slip FORMAT.
  if (labels.some(l => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l) || l.length > 63)) return true;
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1]) &&
      !/^xn--[a-z0-9-]+$/.test(labels[labels.length - 1])) return true;
  return false;
}
// Full URL check incl. DNS. lookup is a test seam.
// Returns {ok} | {ok:false, unsafe:true} | {ok:false, transient:true}
// | {ok:false, notFound:true}.
async function checkUrlSafe(urlStr, lookup) {
  let u;
  try { u = new URL(urlStr); } catch (e) { return { ok: false, unsafe: true }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, unsafe: true };
  if (u.username || u.password) return { ok: false, unsafe: true };
  if (u.port && !['80', '443'].includes(u.port)) return { ok: false, unsafe: true };
  if (unsafeHost(u.hostname)) return { ok: false, unsafe: true };
  let answers;
  try {
    answers = await (lookup || (h => dns.promises.lookup(h, { all: true, verbatim: true })))(u.hostname);
  } catch (e) {
    if (e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA')) return { ok: false, notFound: true };
    return { ok: false, transient: true }; // EAI_AGAIN etc: retry once tomorrow
  }
  const list = (Array.isArray(answers) ? answers : [answers])
    .map(a => (a && typeof a === 'object' ? a.address : a)).filter(Boolean);
  if (!list.length) return { ok: false, notFound: true };
  if (list.some(isBlockedIp)) return { ok: false, unsafe: true }; // ANY bad answer refuses
  return { ok: true, addresses: list };
}
// Pinned transport: connect ONLY to a checked address. The lookup
// callback ignores the name and returns the pinned IP, so a DNS
// answer that changes after the check (rebinding) is never used.
// Host header and TLS servername stay the real hostname, so virtual
// hosting and certificate validation work as normal.
function pinnedOptions(urlStr, init, addresses) {
  const u = new URL(urlStr);
  const ip = addresses[0];
  const family = net.isIP(ip);
  return {
    protocol: u.protocol, hostname: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search, method: 'GET',
    headers: { ...(init.headers || {}), Host: u.host },
    ...(u.protocol === 'https:' ? { servername: u.hostname } : {}),
    signal: init.signal,
    lookup: (host, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      if (options && options.all) return cb(null, [{ address: ip, family }]);
      return cb(null, ip, family);
    },
  };
}
function pinnedRequest(urlStr, init, addresses) {
  const http = require('node:http'); const https = require('node:https');
  const opts = pinnedOptions(urlStr, init || {}, addresses);
  const lib = opts.protocol === 'https:' ? https : http;
  // Explicit agent: an env-proxy (NODE_USE_ENV_PROXY) must never
  // re-resolve the name for us, or pinning is defeated.
  opts.agent = new lib.Agent();
  return new Promise((resolve, reject) => {
    const req = lib.request(opts, res => {
      const chunks = []; let bytes = 0;
      res.on('data', c => {
        bytes += c.length;
        if (bytes > 2 * 1024 * 1024) { req.destroy(new Error('body_too_large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: n => res.headers[String(n).toLowerCase()] || null },
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
function blockedResponse() {
  return { ok: false, status: 0, headers: { get: () => null },
    arrayBuffer: async () => Buffer.alloc(0) };
}
// Fetch wrapper handed to enrichSite in place of the raw fetch:
// checks every hop, follows redirects by hand (max 3), records
// outcome counts so a transient failure is told apart from a site
// that answered with no public email. Never throws.
function makeSafeFetch(opts = {}, stats = {}) {
  const underlying = opts.fetch || fetch;
  const cache = new Map(); // host -> check promise, per enrichment
  const check = urlStr => {
    let host = '';
    try { host = new URL(urlStr).hostname; } catch (e) { /* checkUrlSafe refuses */ }
    if (!cache.has(host)) cache.set(host, checkUrlSafe(urlStr, opts.lookup));
    return cache.get(host);
  };
  return async function safeFetch(urlStr, init = {}) {
    let current = String(urlStr);
    for (let hop = 0; ; hop++) {
      const verdict = await check(current);
      if (!verdict.ok) {
        if (verdict.unsafe) stats.unsafe = (stats.unsafe || 0) + 1;
        else if (verdict.transient) stats.transient = (stats.transient || 0) + 1;
        else stats.notFound = (stats.notFound || 0) + 1;
        return blockedResponse();
      }
      let res;
      try {
        res = opts.fetch
          ? await underlying(current, { ...init, redirect: 'manual' })
          : await (opts.pinnedRequest || pinnedRequest)(current, init, verdict.addresses);
      } catch (e) {
        stats.transient = (stats.transient || 0) + 1; // network/timeout/abort
        return blockedResponse();
      }
      const status = res.status != null ? res.status : (res.ok ? 200 : 404);
      const location = res.headers && res.headers.get ? res.headers.get('location') : null;
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        if (res.body && res.body.cancel) { try { await res.body.cancel(); } catch (e) {} }
        if (hop >= MAX_REDIRECTS) { stats.transient = (stats.transient || 0) + 1; return blockedResponse(); }
        try { current = new URL(location, current).href; }
        catch (e) { stats.unsafe = (stats.unsafe || 0) + 1; return blockedResponse(); }
        continue; // next hop rechecked from the top, DNS included
      }
      if (status === 408 || status === 429 || status >= 500) stats.transient = (stats.transient || 0) + 1;
      else stats.answered = (stats.answered || 0) + 1; // incl. 404: site answered
      return res;
    }
  };
}

function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function settings(db, t) {
  A.settings(db, t); // ensures row
  return db.prepare('SELECT * FROM automation_settings WHERE tenant_id=?').get(t);
}
function firstRunOk(db, t, by) {
  settings(db, t);
  db.prepare("UPDATE automation_settings SET enrich_first_run_ok_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),enrich_first_run_ok_by=? WHERE tenant_id=?")
    .run(String(by || 'michael').slice(0, 60), t);
  audit(db, t, 'enrich_first_run_ok', null);
  return settings(db, t);
}
// Gate check, in order. Returns {ok} or {ok:false, reason}. Pure/read-only.
// Kill switches: MANNA_AUTOMATION and MANNA_AUTO_ENRICH must equal '1'.
// Spend cap: the same user dollar cap as collection; empty/null = do
// not run, never unlimited (enrichment itself is $0 AI, but the cap
// must still be set, and metered spend today must be under it).
function gate(db, t, env = process.env, now = new Date(), opts = {}) {
  const sw = A.switches(env);
  if (!sw.master || !sw.enrich) return { ok: false, reason: 'kill_switch_off' };
  const tg = T.gateTenant(db, t, opts); // Step 7: plan + per-customer opt-in
  if (!tg.ok) return { ok: false, reason: tg.reason, plan: tg.plan };
  const s = settings(db, t);
  if (!A.spendCapAllowsRun(s)) return { ok: false, reason: 'spend_cap_not_set' };
  if (!s.enrich_first_run_ok_at) return { ok: false, reason: 'first_run_waiting_michael_ok' };
  if (s.weekdays_only && C.pacificDay(now).weekend) return { ok: false, reason: 'weekend_weekdays_only' };
  return { ok: true, settings: s };
}
function confirmedJobs(db, t) {
  return db.prepare("SELECT * FROM automation_instructions WHERE tenant_id=? AND status='active' AND confirmed_at IS NOT NULL AND job_json IS NOT NULL ORDER BY id").all(t);
}
// Kept leads only: contacts in a pool item Michael approved (kept),
// under a Scribe-confirmed job, not yet enriched. Tenant-scoped on
// every join, so tenant A can never touch tenant B rows.
// Eligible: never attempted, OR one transient fetch failure whose
// retry day has arrived (retry once, next day; second failure is
// final no_data). Same-day re-runs never re-fetch a failed contact.
function eligible(db, t, instructionId, limit, day) {
  return db.prepare(
    'SELECT c.id, c.email, c.enrich_attempts FROM automation_pool_contacts c' +
    ' JOIN automation_pool_items p ON p.id=c.pool_item_id AND p.tenant_id=c.tenant_id' +
    ' JOIN automation_instructions i ON i.id=p.instruction_id AND i.tenant_id=c.tenant_id' +
    " WHERE c.tenant_id=? AND p.instruction_id=? AND p.status='kept'" +
    ' AND (c.enriched_at IS NULL OR (c.enrich_status=\'fetch_failed_retry\'' +
    ' AND c.enrich_attempts=1 AND c.enrich_retry_day IS NOT NULL AND c.enrich_retry_day<=?))' +
    ' ORDER BY c.id LIMIT ?').all(t, instructionId, day || '9999-12-31', limit);
}
function eligibleCount(db, t, day) {
  let n = 0;
  for (const row of confirmedJobs(db, t)) {
    let job; try { job = JSON.parse(row.job_json); } catch (e) { continue; }
    if (!['public_email', 'business_email'].includes(job.contact_type)) continue;
    n += eligible(db, t, row.id, 100000, day).length;
  }
  return n;
}
function nextDay(day) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function todayAttempted(db, t, day) {
  return db.prepare('SELECT COALESCE(SUM(attempted),0) n FROM automation_enrich_runs WHERE tenant_id=? AND run_day=?').get(t, day).n;
}
function jobTodayAttempted(db, t, instructionId, day) {
  return db.prepare('SELECT COALESCE(SUM(attempted),0) n FROM automation_enrich_runs WHERE tenant_id=? AND instruction_id=? AND run_day=?').get(t, instructionId, day).n;
}
// Metered AI spend today across collection + enrichment, same cap.
function spentToday(db, t, day) {
  const c = db.prepare('SELECT COALESCE(SUM(ai_cost_cents),0) c, COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) u FROM automation_collect_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  const e = db.prepare('SELECT COALESCE(SUM(ai_cost_cents),0) c, COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) u FROM automation_enrich_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  return { cents: c.c + e.c, unmetered: c.u + e.u };
}
// Default enricher: existing enrichSite on the email domain's site,
// but every fetch goes through the SSRF safe-fetch wrapper above
// (enrichSite's own fetchText follows redirects blindly; ours does
// not). fetch/lookup are test seams; noDelay skips the polite delay.
// Returns {name,url,emails} | null (site answered, no public email)
// | {unsafe:true} | {transient:true} (retry once tomorrow).
async function defaultEnrich(domain, opts = {}) {
  if (unsafeHost(domain)) return { unsafe: true };
  const stats = {};
  const lead = await enrichSite({ url: 'https://' + domain + '/', host: domain },
    { fetch: makeSafeFetch(opts, stats) });
  if (!opts.noDelay) await sleep(SITE_DELAY_MS);
  if (lead && (lead.emails || []).length) return lead;
  if (!stats.answered && stats.unsafe) return { unsafe: true };
  if (!stats.answered && stats.transient) return { transient: true };
  return null; // answered (or DNS not-found): no public email, final
}
// One pass at a time per tenant.
const inFlight = new Set();
async function runEnrichment(db, t, opts = {}) {
  if (inFlight.has(t)) return { ran: false, reason: 'already_running', attempted: 0 };
  inFlight.add(t);
  try { return await runInner(db, t, opts); }
  finally { inFlight.delete(t); }
}
async function runInner(db, t, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || new Date();
  const day = C.pacificDay(now).day;
  const g = gate(db, t, env, now, opts);
  if (!g.ok) { audit(db, t, 'enrich_skipped', g.reason); return { ran: false, reason: g.reason, attempted: 0 }; }
  const jobs = confirmedJobs(db, t);
  if (!jobs.length) { audit(db, t, 'enrich_skipped', 'no_confirmed_jobs'); return { ran: false, reason: 'no_confirmed_jobs', attempted: 0 }; }
  const spent = spentToday(db, t, day);
  if (spent.cents >= g.settings.ai_spend_cap_cents) {
    audit(db, t, 'enrich_skipped', 'spend_cap_reached');
    return { ran: false, reason: 'spend_cap_reached', attempted: 0, metered_cost_cents_today: spent.cents, unmetered_runs_today: spent.unmetered };
  }
  let remaining = g.settings.daily_ceiling - todayAttempted(db, t, day);
  if (remaining <= 0) { audit(db, t, 'enrich_skipped', 'daily_ceiling_reached'); return { ran: false, reason: 'daily_ceiling_reached', attempted: 0 }; }
  const enrichFn = opts.enrichFn || (domain => defaultEnrich(domain, opts));
  const summary = { ran: true, day, jobs: 0, attempted: 0, enriched: 0, no_data: 0,
    skipped: 0, retry_scheduled: 0, new_found: 0, added: 0, gated: {},
    tokens_in: 0, tokens_out: 0, ai_model: 'none-no-ai', ai_cost_cents: 0, metered: true };
  for (const row of jobs) {
    if (remaining <= 0) break;
    let job; try { job = JSON.parse(row.job_json); } catch (e) { continue; }
    // Only jobs that stated an email contact type pooled addresses;
    // handle_only/contact_form jobs stored none and enrich none.
    if (!['public_email', 'business_email'].includes(job.contact_type)) {
      audit(db, t, 'enrich_skipped', 'job_contact_type_not_stated'); continue;
    }
    const jobLeft = BATCH - jobTodayAttempted(db, t, row.id, day);
    if (jobLeft <= 0) continue; // per-job daily limit
    const contacts = eligible(db, t, row.id, Math.min(jobLeft, remaining), day);
    if (!contacts.length) continue;
    // Fetch outside any transaction, once per domain per job.
    const byDomain = new Map();
    const updates = []; const candidates = [];
    const jobGated = {};
    const bumpGated = k => { jobGated[k] = (jobGated[k] || 0) + 1; };
    let enriched = 0, noData = 0, skipped = 0, retryScheduled = 0;
    for (const contact of contacts) {
      const domain = (String(contact.email).split('@')[1] || '').toLowerCase();
      const attempts = (contact.enrich_attempts || 0) + 1;
      if (!domain || FREEMAIL.has(domain)) {
        updates.push({ id: contact.id, status: 'skipped_no_site', name: null,
          attempts: contact.enrich_attempts || 0, retryDay: null }); skipped++; continue;
      }
      // SSRF shape gate before any fetch, whatever enrichFn is:
      // planted internal addresses are gated, never fetched.
      if (unsafeHost(domain)) {
        updates.push({ id: contact.id, status: 'skipped_unsafe_host', name: null,
          attempts: contact.enrich_attempts || 0, retryDay: null });
        skipped++; bumpGated('skipped_unsafe_host'); continue;
      }
      if (!byDomain.has(domain)) {
        let lead = null;
        try { lead = await enrichFn(domain); }
        catch (e) { lead = { transient: true }; } // fetch blew up: retry once
        byDomain.set(domain, lead);
      }
      const lead = byDomain.get(domain);
      if (lead && (lead.emails || []).length) {
        updates.push({ id: contact.id, status: 'enriched', name: lead.name || null,
          attempts, retryDay: null });
        enriched++;
        for (const e of lead.emails) candidates.push(e);
      } else if (lead && lead.unsafe) {
        updates.push({ id: contact.id, status: 'skipped_unsafe_host', name: null,
          attempts, retryDay: null });
        skipped++; bumpGated('skipped_unsafe_host');
      } else if (lead && lead.transient && attempts <= 1) {
        // Transient failure, first time: not no_data forever.
        // Retry once, next day; a second failure lands no_data.
        updates.push({ id: contact.id, status: 'fetch_failed_retry', name: null,
          attempts, retryDay: nextDay(day) });
        retryScheduled++; bumpGated('fetch_failed_retry');
      } else {
        updates.push({ id: contact.id, status: 'no_data', name: null,
          attempts, retryDay: null }); noData++;
      }
    }
    // New addresses get the same offline vetting as collection:
    // format, dead list, dedupe vs existing leads + pool in every
    // status. They land in a NEW pooled item awaiting Michael's
    // decision; enrichment never auto-keeps an address.
    const v = C.vet(db, t, candidates);
    const gatedAll = { ...v.gated };
    for (const [k, n] of Object.entries(jobGated)) gatedAll[k] = (gatedAll[k] || 0) + n;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const u of updates) {
        db.prepare("UPDATE automation_pool_contacts SET enriched_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),enrich_status=?,site_name=?,enrich_attempts=?,enrich_retry_day=? WHERE id=? AND tenant_id=? AND (enriched_at IS NULL OR enrich_status='fetch_failed_retry')")
          .run(u.status, u.name, u.attempts, u.retryDay, u.id, t);
      }
      if (v.rows.length) {
        const pool = db.prepare('INSERT INTO automation_pool_items(tenant_id,instruction_id,found,vetted,gated_json,sample_masked) VALUES(?,?,?,?,?,?)')
          .run(t, row.id, candidates.length, v.vetted, JSON.stringify(gatedAll),
            JSON.stringify(v.rows.slice(0, 5).map(r => C.mask(r.email))));
        for (const r of v.rows) {
          db.prepare('INSERT INTO automation_pool_contacts(tenant_id,pool_item_id,email,vetted,gated_reason) VALUES(?,?,?,?,?)')
            .run(t, pool.lastInsertRowid, r.email, r.vetted, r.gated_reason);
        }
      }
      db.prepare('INSERT INTO automation_enrich_runs(tenant_id,instruction_id,run_day,attempted,enriched,no_data,skipped,new_found,added,gated_json,tokens_in,tokens_out,ai_model,ai_cost_cents,metered) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(t, row.id, day, contacts.length, enriched, noData, skipped,
          candidates.length, v.rows.length, JSON.stringify(gatedAll),
          0, 0, 'none-no-ai', 0, 1);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) {}
      audit(db, t, 'enrich_write_failed', 'instruction_' + row.id);
      continue;
    }
    summary.jobs += 1; summary.attempted += contacts.length;
    summary.enriched += enriched; summary.no_data += noData; summary.skipped += skipped;
    summary.retry_scheduled += retryScheduled;
    summary.new_found += candidates.length; summary.added += v.rows.length;
    for (const [k, n] of Object.entries(gatedAll)) summary.gated[k] = (summary.gated[k] || 0) + n;
    remaining -= contacts.length;
  }
  audit(db, t, 'enrich_daily', 'jobs=' + summary.jobs + ' attempted=' + summary.attempted +
    ' enriched=' + summary.enriched + ' no_data=' + summary.no_data + ' skipped=' + summary.skipped +
    ' unsafe=' + (summary.gated.skipped_unsafe_host || 0) +
    ' retry=' + summary.retry_scheduled +
    ' added=' + summary.added + ' tokens=0 ai_cents=0 metered=1');
  return summary;
}
// Server timer: hourly tick, gates decide. Started when the automation
// router loads at boot; inert while switches are OFF.
let timer = null;
function startEnrichTimer(db, t, opts = {}) {
  if (timer) return timer;
  const tick = () => { runEnrichment(db, t, opts).catch(() => {}); };
  timer = setInterval(tick, opts.intervalMs || 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}
function status(db, t, env = process.env, now = new Date()) {
  const s = settings(db, t);
  const day = C.pacificDay(now).day;
  return {
    switches: A.switches(env), gate: gate(db, t, env, now),
    settings: { daily_ceiling: s.daily_ceiling, ai_spend_cap_cents: s.ai_spend_cap_cents,
      weekdays_only: !!s.weekdays_only, enrich_first_run_ok: !!s.enrich_first_run_ok_at },
    confirmed_jobs: confirmedJobs(db, t).length,
    eligible_kept: eligibleCount(db, t, day),
    today_attempted: todayAttempted(db, t, day),
    today_metering: db.prepare('SELECT COALESCE(SUM(tokens_in),0) tokens_in,COALESCE(SUM(tokens_out),0) tokens_out,COALESCE(SUM(ai_cost_cents),0) ai_cost_cents,COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) unmetered_runs FROM automation_enrich_runs WHERE tenant_id=? AND run_day=?').get(t, day),
    method: 'existing site fetch + email extraction, no model, $0 AI',
    batch_per_job_per_day: BATCH,
  };
}
module.exports = { gate, runEnrichment, firstRunOk, status, startEnrichTimer, eligible, FREEMAIL, BATCH,
  _test: { unsafeHost, isBlockedIp, checkUrlSafe, makeSafeFetch, defaultEnrich, MAX_REDIRECTS, pinnedOptions, pinnedRequest } };
