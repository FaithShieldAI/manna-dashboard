'use strict';
/**
 * SES sender worker (2026-12-15, migration 045).
 *
 * Drains ses_outbox through sesWire.processQueue() on its own cycle.
 * Gated OFF by default: starts only when SES_SENDER=1 is set on the
 * host. Deploying this code sends nothing; flipping the switch is
 * Michael's go, after the SES identity/DNS/SNS setup in
 * docs/SES-WIRE-SETUP.md is verified with house-address test sends.
 *
 * Combined capacity: one pipe, one cap. SES_SENDER_BATCH (default 25,
 * hard max 200 in sesWire) per cycle times the interval
 * (SES_SENDER_INTERVAL_MS, default 60s) is the total output rate
 * across every campaign combined. There is no per-sender frame.
 *
 * Safety: timer unref'd, overlap guard, cycle errors logged never
 * thrown. SES unconfigured fails closed inside processQueue (rows stay
 * queued); the worker logs that plainly once per cycle.
 */

const DEFAULT_INTERVAL_MS = 60 * 1000;
const DEFAULT_BATCH = 25;

function sesSenderEnabled(env) {
  return (env || process.env).SES_SENDER === '1';
}

function startSesSenderWorker(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  if (!o.force && !sesSenderEnabled(env)) return null;

  const log = o.log || console;
  const intervalMs = o.intervalMs
    || Math.max(parseInt(env.SES_SENDER_INTERVAL_MS, 10) || DEFAULT_INTERVAL_MS, 5000);
  const batch = o.batch || parseInt(env.SES_SENDER_BATCH, 10) || DEFAULT_BATCH;
  const processFn = o.processFn || (() => {
    const { db } = require('../db');
    const sesWire = require('../lib/sesWire');
    return sesWire.processQueue(db, { limit: batch });
  });

  let running = false;
  let stopped = false;

  async function cycle() {
    if (stopped) return { skipped: true, reason: 'stopped' };
    if (running) return { skipped: true, reason: 'overlap' };
    running = true;
    try {
      const r = await processFn();
      if (r && r.status === 'ses_not_configured') {
        log.error(`[ses-sender] SES not configured; ${r.queued} approved email(s) stay queued, nothing sent`);
      } else if (r && (r.sent || r.failed || r.refused || r.requeued)) {
        log.log(`[ses-sender] sent=${r.sent} failed=${r.failed} refused=${r.refused} requeued=${r.requeued} queued=${r.queued}`);
      }
      return { ok: true, result: r };
    } catch (e) {
      log.error('[ses-sender] cycle failed:', e && e.message ? e.message : e);
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      running = false;
    }
  }

  const firstTimer = setTimeout(() => { cycle(); }, o.firstDelayMs != null ? o.firstDelayMs : 1000);
  if (firstTimer.unref) firstTimer.unref();
  const timer = setInterval(() => { cycle(); }, intervalMs);
  if (timer.unref) timer.unref();

  return {
    cycle,
    isRunning: () => running,
    stop() {
      stopped = true;
      clearTimeout(firstTimer);
      clearInterval(timer);
    },
  };
}

module.exports = { startSesSenderWorker, sesSenderEnabled, DEFAULT_INTERVAL_MS, DEFAULT_BATCH };
