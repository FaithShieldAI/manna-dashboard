'use strict';
/**
 * D2RM Dashboard SaaS — API server (Phase 1).
 *
 * Middleware order matters:
 *   helmet -> json parser -> cookies -> request log -> /api/auth (public,
 *   own limiter) -> /api/* (auth, csrf, api limiter) -> 404 -> error handler
 */
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const compression = require('compression');

const { migrate, db } = require('./db');
const sessions = require('./lib/sessions');
const { requireAuth, requireAuthPage } = require('./middleware/auth');
const { csrfCheck } = require('./middleware/csrf');
const { apiLimiter, beaconLimiter } = require('./middleware/rateLimit');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1); // correct req.ip behind one reverse proxy

app.use(helmet({
  contentSecurityPolicy: false, // frontend served separately in Phase 2
  crossOriginEmbedderPolicy: false,
}));
// Gzip responses (2026-12-06, scribe-speed diagnosis fix 4): the 167 KB
// dashboard page previously shipped uncompressed. Live streams are
// excluded — the compressor must never buffer tokens that are supposed
// to render the moment they are written: the assistant chat stream
// (NDJSON) and the sites realtime stream (SSE, text/event-stream).
app.use(compression({
  filter: (req, res) => {
    const ct = String(res.getHeader('Content-Type') || '');
    if (ct.includes('application/x-ndjson') || ct.includes('text/event-stream')) return false;
    return compression.filter(req, res);
  },
}));
// Stripe webhook: needs the RAW body for signature verification, so it is
// mounted before express.json(). No auth, no CSRF — the Stripe-Signature
// header is the authentication. See src/routes/billingWebhook.js.
app.post('/api/billing/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  require('./routes/billingWebhook'));
// FaithShield Stripe webhook: separate endpoint, separate signing secret
// (STRIPE_FS_WEBHOOK_SECRET) — tracks FaithShield subscription state into
// faithshield_subscriptions and the D2RM 'faithshield' goal counter. Same
// raw-body treatment as the billing webhook above.
// See src/routes/faithshieldWebhook.js.
app.post('/api/billing/webhook/faithshield',
  express.raw({ type: 'application/json', limit: '1mb' }),
  require('./routes/faithshieldWebhook'));
const jsonBody = express.json({ limit: '256kb' });
app.use((req, res, next) => {
  // The dashboard payload sync carries ~0.5MB of panel HTML per push;
  // its route mounts its own 8mb parser (token-gated, same pattern as
  // the other sync routes). The global 256kb parser must not reject
  // those bodies before the route sees them (found live 2026-11-07:
  // every publish came back 413 payload_too_large).
  if (req.path.startsWith('/api/auth/dashboard-payload-sync/')) return next();
  if (req.path.startsWith('/api/auth/lead-collect-sync/')) return next();
  // The migration restore door carries a full backup snapshot (tens of
  // MB; its route mounts its own 100mb parser, token-gated like the
  // other doors). migration-import gets the same exemption: its route
  // mounts a 100mb parser (raised 2026-11-19: the export had grown past
  // 50mb, so a real self-heal restore would have failed on size alone),
  // but until 2026-11-18 this middleware rejected
  // every import body over 256kb before the route could see it, which
  // would have failed any real self-heal restore on size alone.
  if (req.path.startsWith('/api/auth/migration-restore/')) return next();
  if (req.path.startsWith('/api/auth/migration-import/')) return next();
  // The contacts mirror posts batches of up to 1000 contacts (its route
  // mounts its own 5mb parser, token-gated like the other sync routes).
  if (req.path.startsWith('/api/auth/contacts-sync/')) return next();
  // The PR targets seed door carries the parsed press board (several MB
  // of entries; its route mounts its own 16mb parser, token-gated like
  // the other doors).
  if (req.path.startsWith('/api/auth/pr-targets-seed/')) return next();
  if (req.path === '/api/contact-import/preview' || req.path === '/api/contact-import/commit') return next();
  return jsonBody(req, res, next);
});
// Influencer auto-provision webhook (Armor Bearer -> Manna). Mounted before
// the authenticated /api router: the X-Webhook-Secret header IS the auth.
// See src/routes/influencerWebhook.js.
app.post('/api/webhooks/influencer-provision', require('./routes/influencerWebhook'));
// SES bounce/complaint webhook (SNS -> dead list). SNS posts text/plain
// JSON; the SNS signature + pinned topic ARN are the auth, and the route
// fails closed until SES_SNS_TOPIC_ARN is set. See src/routes/sesWebhook.js
// and docs/SES-WIRE-SETUP.md.
app.post('/api/webhooks/ses-sns',
  express.text({ type: '*/*', limit: '256kb' }),
  require('./routes/sesWebhook'));
app.use(cookieParser());

// Minimal request log (method, path, status, ms) — no bodies, no cookies.
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    // eslint-disable-next-line no-console
    console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - t}ms`);
  });
  next();
});

// First-party visit tracking: logs page views to site_visits so we know
// which landing pages work and can attribute signups. Server-side, so ad
// blockers can't touch it. See src/middleware/visitTracking.js.
const { visitTracking } = require('./middleware/visitTracking');
app.use(visitTracking(() => db));

// --- frontend ---------------------------------------------------------------
// Static assets (CSS/JS/wordmarks). Auth pages use external files only so
// they can carry a strict Content-Security-Policy.
const path = require('path');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const STRICT_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; "
  + "img-src 'self' data:; font-src 'self'; connect-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

function strictCsp(req, res, next) {
  res.set('Content-Security-Policy', STRICT_CSP);
  next();
}

app.use('/css', strictCsp, express.static(path.join(PUBLIC_DIR, 'css'), { maxAge: '1h' }));
app.use('/js', strictCsp, express.static(path.join(PUBLIC_DIR, 'js'), { maxAge: '1h' }));

// Direct .html access to gated pages must go through the canonical routes
// below, which enforce auth. express.static would otherwise serve
// /leads.html, /onboarding.html and /dashboard-template.html raw to anyone
// (no auth, no CSP header). Public legal pages canonicalize the same way so
// they always carry the strict CSP header.
const HTML_CANONICAL = {
  '/leads.html': '/leads',
  '/onboarding.html': '/onboarding',
  '/dashboard-template.html': '/app',
  '/terms.html': '/terms',
  '/privacy.html': '/privacy',
};
app.use((req, res, next) => {
  const target = req.method === 'GET' && HTML_CANONICAL[req.path];
  if (target) return res.redirect(target);
  next();
});
// Wordmark + any other root-level public assets (dashboard template refs).
app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: false }));

function sendPage(file) {
  return (req, res) => {
    res.set('Content-Security-Policy', STRICT_CSP);
    res.sendFile(path.join(PUBLIC_DIR, file));
  };
}
app.get('/login', sendPage('login.html'));
app.get('/signup', sendPage('signup.html'));
app.get('/forgot', sendPage('forgot.html'));
app.get('/reset', sendPage('reset.html'));
app.get('/verify', sendPage('verify.html'));
app.get('/leads', requireAuthPage, (req, res) => res.redirect('/app#leads'));
app.get('/onboarding', requireAuthPage, sendPage('onboarding.html'));
app.get('/terms', sendPage('terms.html'));
app.get('/privacy', sendPage('privacy.html'));

// i18n dictionaries for static pages (dashboard gets server-injected dicts).
// Single source of truth: <repo>/translations/<lang>.json
const I18N_LANGS = ['en', 'es', 'fr', 'de', 'pt', 'tl', 'ro', 'id'];
app.get('/i18n/:lang.json', (req, res) => {
  const lang = String(req.params.lang || '').toLowerCase();
  if (!/^[a-z]{2}$/.test(lang)) return res.status(400).json({ error: 'bad lang' });
  const useLang = I18N_LANGS.includes(lang) ? lang : 'en';
  const dir = path.join(__dirname, '..', 'translations') + path.sep;
  const file = path.join(dir, useLang + '.json');
  if (!path.resolve(file).startsWith(dir)) return res.status(400).json({ error: 'bad lang' });
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600');
  res.sendFile(file, err => { if (err && !res.headersSent) res.status(404).json({ error: 'not found' }); });
});

// /app — the dashboard, auth-gated, per-tenant data injected at serve time.
const { serveApp } = require('./app-serve');
app.get('/app', requireAuthPage, (req, res) => serveApp(req, res));

// Root — the front door. A visitor with no session gets the SALES PAGE
// (public/sales.html, the Manna landing page wired into the app); a
// signed-in user goes straight to /app, exactly what the old redirect
// chain achieved. Served WITHOUT the strict CSP on purpose: the sales
// page is a self-contained marketing page with one inline <style> block
// and no scripts, and STRICT_CSP (style-src 'self') would strip its
// styling. The auth pages keep STRICT_CSP via sendPage above.
const { collectRootArrival, utmQueryString } = require('./lib/trackerCollect');
app.get('/', (req, res) => {
  // One server-side tracker pageview for every human root arrival,
  // signed in or out (2026-12-17: the client beacon on sales.html
  // never fired for signed-in tagged arrivals, and the redirect
  // dropped the utm tags). Fire and forget: the page never waits
  // on analytics. Guards (GET-only, prefetch/bot skip, rate cap,
  // circuit breaker, timeout, kill switch) run synchronously
  // inside collectRootArrival before the fetch starts; failures
  // are swallowed there, and the catch here is belt and braces so
  // no rejection can ever surface at the front door.
  collectRootArrival(req).catch(() => {});
  const token = req.cookies && req.cookies[sessions.COOKIE_NAME];
  if (sessions.verifySession(token)) {
    return res.redirect('/app' + utmQueryString(req.query));
  }
  res.sendFile(path.join(PUBLIC_DIR, 'sales.html'));
});

// --- public ----------------------------------------------------------------
app.get('/health', (req, res) => res.json({ ok: true, service: 'd2rm-dashboard-saas', version: '0.1.0' }));
// PR email tracking: GET /t/o/:token (open pixel) and /t/c/:token
// (click redirect). PUBLIC and pre-auth by design — a mail client
// has no session; the HMAC-signed token is the credential. Mounted
// at the root so the paths in sent mail are exactly /t/o/... and
// /t/c/... on the Manna public domain. See src/routes/track.js.
app.use(require('./routes/track'));
// Auth endpoints also require the X-Requested-With header on mutations:
// uniform CSRF posture, no pre-auth token dance needed since we control the
// frontend and always send the header.
app.use('/api/auth', csrfCheck, require('./routes/auth'));

// Public realtime beacon: POST /api/collect/:siteKey
// Keyed by per-site collect_key (NOT the session cookie) so third-party
// pages can beacon in. CSRF-exempt by design — the collect_key is the auth.
app.post('/api/collect/:siteKey', beaconLimiter, (req, res) => {
  try {
    const siteKey = String(req.params.siteKey || '').toLowerCase();
    const { collect_key, event_name, session_key, metadata } = req.body || {};
    if (!collect_key || typeof event_name !== 'string' || !event_name.trim()) {
      return res.status(400).json({ ok: false, error: 'invalid_beacon' });
    }
    if (event_name.length > 80) {
      return res.status(400).json({ ok: false, error: 'event_name_too_long' });
    }
    const site = db.prepare('SELECT id, tenant_id FROM sites WHERE site_key = ? AND collect_key = ?')
      .get(siteKey, String(collect_key));
    if (!site) {
      // Same shape as bad input — the key is a secret, don't oracle it.
      return res.status(400).json({ ok: false, error: 'invalid_beacon' });
    }
    let metaJson = null;
    if (metadata !== undefined) {
      try { metaJson = JSON.stringify(metadata).slice(0, 2000); }
      catch (e) { metaJson = null; }
    }
    db.prepare(`
      INSERT INTO site_events (tenant_id, site_id, event_name, occurred_at, session_key, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(site.tenant_id, site.id, event_name.trim(),
        new Date().toISOString(),
        typeof session_key === 'string' ? session_key.slice(0, 128) : null,
        metaJson);
    res.json({ ok: true });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[beacon]', e);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

// --- protected ---------------------------------------------------------------
const api = express.Router();
api.use(requireAuth);
api.use(csrfCheck);
api.use(apiLimiter);

api.use('/overview', require('./routes/overview'));
api.use('/content', require('./routes/content'));
api.use('/sites', require('./routes/sites'));
api.use('/email', require('./routes/email'));
api.use('/drips', require('./routes/drips'));
api.use('/engagement', require('./routes/engagement'));
api.use('/funnels', require('./routes/funnels'));
api.use('/influencers', require('./routes/influencers'));
api.use('/vetted', require('./routes/vetted'));
api.use('/ip-registry', require('./routes/ipRegistry'));
api.use('/billing', require('./routes/billing'));
api.use('/team', require('./routes/team'));
api.use('/leads', require('./routes/leads'));
api.use('/contact-import', require('./routes/contactImport'));
api.use('/onboarding', require('./routes/onboarding'));
api.use('/assistant', require('./routes/assistant'));
api.use('/scribe', require('./routes/scribe'));
api.use('/videos', require('./routes/videos'));
api.use('/admin', require('./routes/admin'));
api.use('/pr', require('./routes/pr'));
api.use('/schools', require('./routes/schools'));
api.use('/growth', require('./routes/growth'));
api.use('/facebook', require('./routes/facebook'));
api.use('/social', require('./routes/socialConnect'));
// Agent Team Phase 1 morning read + health + decisions (2026-12-15).
// House-tenant only inside the router; auth/CSRF/limiter from api above.
api.use('/agents', require('./routes/agents'));

// Compat shim: query-param style tracker endpoints the dashboard HTML calls
// (API_BASE + '/api/stats?site=KEY'). Tenant-scoped site check first, then
// the same house-tracker reads as routes/sites.js (2026-11-10: the old
// shim summed the never-populated local tables and hardcoded the
// breakdown arrays empty). Tracker failure -> 502, never zeros.
const { activeNow } = require('./routes/sites');
const tracker = require('./lib/tracker');
api.get('/stats', async (req, res) => {
  const key = String(req.query.site || '').toLowerCase();
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
  const site = req.tdb.getSite(key);
  if (!site) return res.status(404).json({ ok: false, error: 'site_not_found' });
  try {
    res.json(await tracker.fetchStats(site.site_key, days));
  } catch (e) {
    tracker.sendTrackerError(res, e, '[shim/stats]');
  }
});
api.get('/realtime', async (req, res) => {
  const key = String(req.query.site || '').toLowerCase();
  const site = req.tdb.getSite(key);
  if (!site) return res.status(404).json({ ok: false, error: 'site_not_found' });
  try {
    const rt = await tracker.fetchRealtime(site.site_key);
    const n = rt.unknownSite ? activeNow(req.tenant.id, site.id, 5) : rt.active_now;
    res.json({ ok: true, site: site.site_key, active_now: n });
  } catch (e) {
    tracker.sendTrackerError(res, e, '[shim/realtime]');
  }
});
api.get('/breakdown', async (req, res) => {
  const key = String(req.query.site || '').toLowerCase();
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
  const site = req.tdb.getSite(key);
  if (!site) return res.status(404).json({ ok: false, error: 'site_not_found' });
  try {
    res.json(await tracker.fetchBreakdown(site.site_key, days));
  } catch (e) {
    tracker.sendTrackerError(res, e, '[shim/breakdown]');
  }
});

const { social, goals } = require('./routes/socialGoals');
api.use('/social', social);
api.use('/goals', goals);

// Serve-time transform health: verifies every string/regex replacement target
// in app-serve.js still exists in the dashboard template. Auth-gated; safe to
// poll after deploys that touch the template.
const { checkTransforms: checkServeTransforms } = require('./app-serve');
api.get('/transform-health', (req, res) => {
  try {
    const checks = checkServeTransforms();
    const failed = checks.filter(c => !c.ok);
    res.json({ ok: failed.length === 0, checks });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'template_unavailable', detail: e.message });
  }
});

app.use('/api', api);

// --- 404 + error handler -------------------------------------------------------
app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Body-parser errors already carry a proper status: 413 for bodies over the
  // express.json() 256kb limit, 400 for malformed JSON. Return those instead
  // of a generic 500 so clients can tell their request apart from a crash.
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ ok: false, error: 'payload_too_large' });
  }
  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    return res.status(400).json({ ok: false, error: 'malformed_json' });
  }
  // eslint-disable-next-line no-console
  console.error('[unhandled]', err);
  res.status(500).json({ ok: false, error: 'server_error' });
});

// --- boot ----------------------------------------------------------------------
// A failed migration must be loud and final (red-team round 1, F-A1):
// never serve traffic against a half-migrated database. The throw is
// deliberate — process supervisors surface a crash with this message far
// better than a quiet boot on a broken schema.
try {
  migrate();
} catch (e) {
  // eslint-disable-next-line no-console
  console.error(`[boot] FATAL: database migration failed — refusing to start: ${e && e.message ? e.message : e}`);
  throw e;
}

// Seed the house contacts on startup (if not already present)
try {
  const { seedInfluencers } = require('../scripts/seed-contacts');
  Promise.resolve(seedInfluencers()).catch(e => {
    console.error('[seed] Startup seed failed:', e.message);
  });
} catch (e) {
  console.error('[seed] Startup seed failed:', e.message);
}

// Register shipped media-library films into content_items on startup
// (2026-10-31: the final films live in Manna's Content Library)
if (process.env.MANNA_SKIP_MEDIA_SEED !== '1') {
  try {
    const { seedMediaLibrary } = require('./lib/mediaLibrarySeed');
    const { db } = require('./db');
    const n = seedMediaLibrary(db);
    if (n) console.log(`[seed] media library: registered ${n} film(s)`);
  } catch (e) {
    console.error('[seed] Media library seed failed:', e.message);
  }
}

// Import the press connections list into the house tenant's PR tab
// (2026-11-01: the connections list belongs in the PR tab). The
// seeder is a no-op until ~/workspace/press/targets-2026-11-01.md
// exists, and idempotent once it does.
if (process.env.MANNA_SKIP_PR_SEED !== '1') {
  try {
    const { seedPrTargets } = require('./lib/prTargetsSeed');
    const { db } = require('./db');
    const r = seedPrTargets(db);
    if (r.inserted) console.log(`[seed] PR targets: imported ${r.inserted} connection(s)`);
  } catch (e) {
    console.error('[seed] PR targets seed failed:', e.message);
  }
}

// Seed starter data (goals, zeroed email snapshot rows) on startup.
// 2026-11-19 (full-package rule): ONLY the house tenant and Armor Bearer
// affiliate tenants (plan='influencer') get the starter goals. A
// standalone Manna signup starts from scratch and is never seeded here.
// Campaigns are NOT seeded (2026-11-18 isolation fix): the seed used to
// plant the house tenant's real campaigns into every tenant.
try {
  const { seedDemoData } = require('../scripts/seed-demo-data');
  const { db } = require('./db');
  const slugs = db.prepare(
    "SELECT slug FROM tenants WHERE id = 1 OR plan = 'influencer'"
  ).all().map(r => r.slug);
  for (const slug of slugs) {
    Promise.resolve(seedDemoData(slug)).catch(e => {
      console.error(`[seed] Demo data seed failed for ${slug}:`, e.message);
    });
  }
} catch (e) {
  console.error('[seed] Demo data seed failed:', e.message);
}

sessions.purgeExpired();
setInterval(() => sessions.purgeExpired(), 60 * 60 * 1000).unref(); // hourly

// Agent Team Phase 1 worker (2026-12-15): compiles the morning read every
// 15 minutes inside Manna. Gated OFF unless MANNA_AGENT_TEAM=1 is set on
// the host, so deploying this code changes nothing until Michael's go.
// Guarded like the seeds above: a worker failure logs and never blocks
// boot or takes the product down.
try {
  const { startAgentTeamWorker } = require('./workers/agentTeamWorker');
  const agentWorker = startAgentTeamWorker();
  if (agentWorker) {
    // eslint-disable-next-line no-console
    console.log('[agents] Agent Team worker on (MANNA_AGENT_TEAM=1), cycle every 15 minutes');
  }
} catch (e) {
  // eslint-disable-next-line no-console
  console.error('[agents] Agent Team worker failed to start:', e.message);
}

// SES sender worker (2026-12-15): drains the approved-mail outbox
// (migration 045). Gated OFF unless SES_SENDER=1 is set on the host, so
// deploying this code sends nothing. Guarded like the agent worker: a
// failure logs and never blocks boot.
try {
  const { startSesSenderWorker } = require('./workers/sesSenderWorker');
  const sesWorker = startSesSenderWorker();
  if (sesWorker) {
    // eslint-disable-next-line no-console
    console.log('[ses-sender] SES sender worker on (SES_SENDER=1)');
  }
} catch (e) {
  // eslint-disable-next-line no-console
  console.error('[ses-sender] SES sender worker failed to start:', e.message);
}

if (require.main === module) {
  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`[d2rm-dashboard-saas] listening on :${PORT} (env=${process.env.NODE_ENV || 'development'})`);
    try {
      // No secrets — provider names + from-domain only, safe for logs.
      // eslint-disable-next-line no-console
      console.log(`[mailer] provider-chain=${require('./lib/mailer').describeProvider()}`
        + ` ses_region=${require('./config').awsRegion}`
        + ` from_domain=${(require('./config').sesFromEmail || '').split('@')[1] || 'unset'}`);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[mailer] status log failed:', e.message);
    }
  });
}

module.exports = app; // for tests
