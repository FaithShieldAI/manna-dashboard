'use strict';
/**
 * Server-side root-arrival beacon to the house tracker
 * (muse4.pythonanywhere.com /collect, site "manna").
 *
 * Why server-side (2026-12-17 tracking proof failure): the client
 * beacon lived only on public/sales.html, so a signed-in tagged
 * arrival was redirected / -> /app, the query string was dropped,
 * and no beacon ever fired (/app CSP also blocks the external
 * script). Signed-out, the client beacon waited for window load
 * and could be ad-blocked, which is why tracker volume ran far
 * below Manna's own site_visits log. Firing the same payload from
 * the root handler covers both states exactly once; sales.html no
 * longer carries the client script, so signed-out arrivals are not
 * double-counted.
 *
 * Contract: never break or delay the front door. The root handler
 * calls this fire-and-forget (no await); guards and payload build
 * run synchronously, only the fetch is async. Bounded by timeout,
 * all failures swallowed and logged, bots skipped
 * with the same BOT_RE as visitTracking. Only utm_* tags are read
 * or forwarded; no other query value leaves this server.
 * TRACKER_COLLECT=0 disables. TRACKER_BASE_URL overrides the base
 * (tests); in NODE_ENV=test a non-loopback base is refused, same
 * rule as src/lib/tracker.js.
 */
const crypto = require('crypto');
const { BOT_RE } = require('../middleware/visitTracking');

const DEFAULT_BASE = 'https://muse4.pythonanywhere.com';
const TIMEOUT_MS = 2500;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

function base() {
  return (process.env.TRACKER_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

function cleanUtm(value) {
  if (typeof value !== 'string') return '';
  // One value, bounded, no control chars or whitespace runs that
  // could smuggle a second field into downstream logs.
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
}

function utmFromQuery(query) {
  const out = {};
  for (const k of UTM_KEYS) out[k] = cleanUtm(query && query[k]);
  return out;
}

// Query string carrying only the allowlisted utm tags, for the
// signed-in / -> /app redirect. Empty string when no tags present.
function utmQueryString(query) {
  const utm = utmFromQuery(query);
  const params = new URLSearchParams();
  for (const k of UTM_KEYS) if (utm[k]) params.set(k, utm[k]);
  const qs = params.toString();
  return qs ? '?' + qs : '';
}

function deviceFromUa(ua) {
  if (/iPhone|iPod|Android.*Mobile|Mobile/i.test(ua)) return 'mobile';
  if (/iPad|Tablet/i.test(ua)) return 'tablet';
  return 'desktop';
}
function browserFromUa(ua) {
  if (/Edg\//.test(ua)) return 'edge';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  if (/Firefox\//.test(ua)) return 'firefox';
  return 'other';
}
function osFromUa(ua) {
  if (/Windows/.test(ua)) return 'windows';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Mac OS/.test(ua)) return 'macos';
  if (/Linux/.test(ua)) return 'linux';
  return 'other';
}

function buildPayload(req) {
  const ua = String(req.get('user-agent') || '').slice(0, 300);
  const utm = utmFromQuery(req.query);
  const qs = utmQueryString(req.query);
  return {
    site: 'manna',
    type: 'pageview',
    sid: crypto.createHash('sha256')
      .update(String(req.visitSessionId || 'server-root')).digest('hex').slice(0, 32),
    ts: Date.now(),
    page: '/' + qs,
    title: 'Manna',
    referrer: String(req.get('referer') || '').slice(0, 500),
    device: deviceFromUa(ua),
    browser: browserFromUa(ua),
    os: osFromUa(ua),
    screen: '',
    lang: String(req.get('accept-language') || '').slice(0, 10),
    ...utm,
  };
}

// Fire one pageview for a root arrival. Resolves true when the
// tracker accepted it (2xx), false when skipped or failed. Never
// throws. Caller does not await: page serving never waits on this.
// Flood + outage guards: cap outbound beacons per minute and stop
// trying for a minute after a failure, so a root flood cannot
// amplify into the tracker and a dead tracker cannot tax every
// front-door load with the full timeout. Page serving is never
// gated by either guard; only the beacon is skipped.
const MAX_PER_MINUTE = 120;
let windowStart = 0;
let windowCount = 0;
let downUntil = 0;

async function collectRootArrival(req) {
  try {
    if (process.env.TRACKER_COLLECT === '0') return false;
    if (req.method !== 'GET') return false;
    const purpose = String(req.get('sec-purpose') || req.get('purpose') || '');
    if (/prefetch|prerender/i.test(purpose)) return false;
    const now = Date.now();
    if (now < downUntil) return false;
    if (now - windowStart >= 60000) { windowStart = now; windowCount = 0; }
    if (++windowCount > MAX_PER_MINUTE) return false;
    const ua = String(req.get('user-agent') || '');
    if (BOT_RE.test(ua)) return false;
    if (process.env.NODE_ENV === 'test') {
      const host = new URL(base()).hostname.toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return false;
    }
    const res = await fetch(base() + '/collect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Forward the visitor UA so the tracker records the real
        // browser/device, not this server's fetch client.
        'User-Agent': ua.slice(0, 300),
      },
      body: JSON.stringify(buildPayload(req)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      downUntil = Date.now() + 60000;
      console.error('[tracker-collect] tracker answered HTTP ' + res.status);
      return false;
    }
    return true;
  } catch (e) {
    downUntil = Date.now() + 60000;
    console.error('[tracker-collect] failed:', e && e.message ? e.message : e);
    return false;
  }
}

module.exports = { collectRootArrival, utmQueryString, utmFromQuery, buildPayload };
