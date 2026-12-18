'use strict';
/**
 * Agent Team worker: the Phase 1 agents' own schedule inside Manna
 * (Michael's order, 2026-12-15; plan Phase 1).
 *
 * One cycle compiles the morning read (Morning Numbers, lookers summary,
 * Health, Project Manager compile) for the house tenant and records every
 * agent run. Cycles run every 15 minutes, so the read is live and true at
 * first read in the morning and the health lines stay fresh all day.
 *
 * Gated OFF by default: the worker only starts when MANNA_AGENT_TEAM=1 is
 * set in the host environment. Deploying the code changes nothing until
 * Michael gives the go and the setting is flipped on the host. Documented
 * in .env.example.
 *
 * Neon pipe (follow-up chain Step 1, 2026-12-15): each cycle first
 * refreshes the FaithShield user-count snapshot from Neon, async,
 * when NEON_READONLY_DATABASE_URL is set, then compiles. A refresh
 * failure records its own feed_down agent run inside the pipe and the
 * compile still runs on the last true snapshot; it never kills the
 * cycle or the product. Env unset: no refresh is attempted at all.
 *
 * Safety (plan rule 9): backstage machinery never takes down the product.
 * The timer is unref'd, a cycle that is still running makes the next tick
 * skip (overlap guard), and cycle errors are logged, never thrown. The
 * compile itself is read-only against product data and idempotent per
 * day, so a restart mid-cycle loses nothing.
 */

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;

function agentTeamEnabled(env) {
  return (env || process.env).MANNA_AGENT_TEAM === '1';
}

/**
 * Start the worker. opts:
 *   db          database handle (defaults to src/db)
 *   intervalMs  cycle interval (default 15 minutes)
 *   compileFn   test seam; defaults to compileMorningRead for house tenant
 *   neonRefreshFn test seam; defaults to the Neon pipe refresh. Called
 *               before compile only when NEON_READONLY_DATABASE_URL is
 *               set in opts.env / process.env.
 *   env         environment override (tests)
 *   log         logger (defaults to console)
 * Returns { cycle, stop, isRunning } or null when disabled by env and
 * opts.force is not set.
 */
function startAgentTeamWorker(opts) {
  const o = opts || {};
  if (!o.force && !agentTeamEnabled(o.env)) return null;

  const log = o.log || console;
  const intervalMs = o.intervalMs || DEFAULT_INTERVAL_MS;
  const compileFn = o.compileFn || (() => {
    const { db } = require('../db');
    const { compileMorningRead, HOUSE_TENANT_ID } = require('../lib/agents/phase1');
    return compileMorningRead(db, { tenantId: HOUSE_TENANT_ID, env: o.env });
  });
  const neonRefreshFn = o.neonRefreshFn || (() => {
    const { db } = require('../db');
    const neonPipe = require('../lib/agents/neonPipe');
    return neonPipe.refreshNeonSnapshot(db, { env: o.env });
  });
  // Server-side timers (2026-12-17): Armor Bearer pull and sign-up
  // alert backstop ride this timer instead of Muse crons. Each is
  // gated OFF by its own env flag inside its module, so a cycle with
  // the flags unset does exactly what it did before.
  const abPullFn = o.abPullFn || (() => {
    const { db } = require('../db');
    return require('../lib/abSyncPull').pullAbCounts({ db, env: o.env });
  });
  const signupBackstopFn = o.signupBackstopFn || (() => {
    const { db } = require('../db');
    return require('../lib/signupAlertBackstop')
      .runSignupAlertBackstop({ db, env: o.env });
  });

  let running = false;
  let stopped = false;

  async function cycle() {
    if (stopped) return { skipped: true, reason: 'stopped' };
    if (running) return { skipped: true, reason: 'overlap' };
    running = true;
    try {
      // Neon refresh before compile, only when configured. The pipe
      // records its own feed_down run and never throws; this guard is
      // belt and braces so even a surprise throw cannot skip compile.
      const neonPipe = require('../lib/agents/neonPipe');
      if (neonPipe.neonConfigured(o.env)) {
        try {
          const refreshed = await neonRefreshFn();
          if (refreshed && !refreshed.ok) {
            log.error('[agents] neon refresh feed down:', refreshed.error || 'unknown');
          }
        } catch (e) {
          log.error('[agents] neon refresh failed:', e && e.message ? e.message : e);
        }
      }
      // Mechanical timers before compile, so the morning read sees
      // this cycle's Armor Bearer counts. Each records its own
      // failure state and never throws; guards are belt and braces.
      try {
        const pulled = await abPullFn();
        if (pulled && pulled.ok === false) {
          log.error('[agents] armor bearer pull failed:', pulled.error || 'unknown');
          if (pulled.alert && pulled.alert.attempted) {
            log.error('[agents] armor bearer sync failure alert '
              + (pulled.alert.sent ? 'sent to Michael.' : 'stubbed, owed until a real mail pipe exists.'));
          }
        }
      } catch (e) {
        log.error('[agents] armor bearer pull failed:', e && e.message ? e.message : e);
      }
      try {
        const backstop = await signupBackstopFn();
        if (backstop && (backstop.alerted || backstop.stubbed || backstop.errors)) {
          log.log(`[agents] signup alert backstop: alerted=${backstop.alerted} stubbed=${backstop.stubbed} pending=${backstop.pending} errors=${backstop.errors || 0}`);
        }
      } catch (e) {
        log.error('[agents] signup alert backstop failed:', e && e.message ? e.message : e);
      }
      const payload = await compileFn();
      const down = payload && payload.feed_down_lines
        ? payload.feed_down_lines.length : 0;
      log.log(`[agents] cycle compiled morning read ${payload ? payload.read_date : '?'}`
        + (down ? ` with ${down} feed-down line(s)` : ' clean'));
      return { ok: true, payload };
    } catch (e) {
      // Logged, never thrown: an agent failure degrades to a health line
      // and a watcher alarm, never to a dead Manna.
      log.error('[agents] cycle failed:', e && e.message ? e.message : e);
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      running = false;
    }
  }

  // First cycle shortly after boot so the morning read exists without
  // waiting a full interval; async and unref'd so boot never blocks.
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

module.exports = { startAgentTeamWorker, agentTeamEnabled, DEFAULT_INTERVAL_MS };
