#!/usr/bin/env node
'use strict';
/**
 * Agent health watcher: the small outside check (plan roster 2).
 * If Manna or its agents die, silence must not read as health. This script
 * runs OUTSIDE the app process, on the host's own schedule, and alarms by
 * exit code plus one plain line per problem.
 *
 * Checks:
 *   1. GET the app health endpoint (default http://127.0.0.1:3000/health,
 *      localhost only unless MANNA_HEALTH_URL says otherwise).
 *   2. Read agent_runs in the database (DATABASE_PATH) read-only: every
 *      Phase 1 agent must have a run inside MANNA_AGENT_SILENT_MINUTES
 *      (default 60, four missed 15-minute cycles), and its latest run
 *      must not be feed_down or error.
 *
 * Exit 0 and one OK line when all is well. Exit 1 with plain lines when
 * the app is down, an agent is silent, or a feed is down. Exit 2 on a
 * usage or configuration error (for example no database file).
 *
 * Host use (only after Michael's deploy go and MANNA_AGENT_TEAM=1 is set
 * on the app): cron every 15 minutes on the Manna host, mail or page on
 * nonzero exit. Crontab line (schedule field: every 15 minutes):
 *   DATABASE_PATH=/var/data/manna.db node scripts/agent-health-watch.js
 * Do not schedule it while the agent team is still gated off: with the
 * worker off, every agent is silent by design and the watcher will say so.
 *
 * Env: MANNA_HEALTH_URL, DATABASE_PATH, MANNA_AGENT_SILENT_MINUTES,
 *      MANNA_WATCH_TIMEOUT_MS (default 5000).
 */

const fs = require('fs');
const path = require('path');

const AGENTS = ['morning_numbers', 'health', 'lookers', 'project_manager'];

function silentMinutes() {
  const n = parseInt(process.env.MANNA_AGENT_SILENT_MINUTES, 10);
  return Number.isFinite(n) && n > 0 ? n : 60;
}

async function checkHealthEndpoint(problems) {
  const url = process.env.MANNA_HEALTH_URL || 'http://127.0.0.1:3000/health';
  const timeoutMs = parseInt(process.env.MANNA_WATCH_TIMEOUT_MS, 10) || 5000;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      problems.push(`Manna health endpoint answered ${res.status} at ${url}. The app is not well.`);
      return;
    }
    const body = await res.json().catch(() => null);
    if (!body || body.ok !== true) {
      problems.push(`Manna health endpoint at ${url} did not answer ok. The app is not well.`);
    }
  } catch (e) {
    problems.push(`Manna health endpoint unreachable at ${url} (${e.message}). The app may be down.`);
  }
}

function checkAgentRuns(problems) {
  const dbPath = process.env.DATABASE_PATH
    || path.join(__dirname, '..', 'data', 'd2rm-dashboard.db');
  if (!fs.existsSync(dbPath)) {
    const e = new Error(`database file not found: ${dbPath} (set DATABASE_PATH)`);
    e.configError = true;
    throw e;
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'"
    ).get();
    if (!hasTable) {
      problems.push('Agent runs table is missing. Migration 043 has not run, or this is the wrong database.');
      return;
    }
    const limitMin = silentMinutes();
    const now = Date.now();
    for (const agent of AGENTS) {
      const row = db.prepare(
        'SELECT status, finished_at FROM agent_runs WHERE agent = ? ORDER BY id DESC LIMIT 1'
      ).get(agent);
      if (!row) {
        problems.push(`Agent ${agent} has never run. Silence is not health.`);
        continue;
      }
      const ageMin = (now - new Date(row.finished_at).getTime()) / 60000;
      if (!Number.isFinite(ageMin)) {
        problems.push(`Agent ${agent} last run time is unreadable (${row.finished_at}). Silence is not health.`);
      } else if (ageMin < -5) {
        problems.push(`Agent ${agent} last run time is in the future (${row.finished_at}). The clock is wrong; silence cannot be judged.`);
      } else if (ageMin > limitMin) {
        problems.push(`Agent ${agent} is silent: last run ${Math.round(ageMin)} minutes ago (limit ${limitMin}).`);
      } else if (row.status !== 'ok') {
        problems.push(`Agent ${agent} last run was ${row.status} at ${row.finished_at}. A feed is down.`);
      }
    }
  } finally {
    db.close();
  }
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    // eslint-disable-next-line no-console
    console.log('Usage: DATABASE_PATH=<manna.db> node scripts/agent-health-watch.js');
    // eslint-disable-next-line no-console
    console.log('Env: MANNA_HEALTH_URL (default http://127.0.0.1:3000/health),');
    // eslint-disable-next-line no-console
    console.log('     MANNA_AGENT_SILENT_MINUTES (default 60). Exit 1 = alarm.');
    return 0;
  }
  const problems = [];
  await checkHealthEndpoint(problems);
  checkAgentRuns(problems);
  if (problems.length) {
    for (const p of problems) {
      // eslint-disable-next-line no-console
      console.log(`AGENT WATCH ALARM: ${p}`);
    }
    return 1;
  }
  // eslint-disable-next-line no-console
  console.log('Agent watch OK: Manna answering, all four Phase 1 agents reporting, no feed down.');
  return 0;
}

if (require.main === module) {
  main()
    .then(code => { process.exitCode = code; })
    .catch(e => {
      // eslint-disable-next-line no-console
      console.error(`AGENT WATCH ERROR: ${e.message}`);
      process.exitCode = e.configError ? 2 : 1;
    });
}

module.exports = { main, checkAgentRuns, checkHealthEndpoint };
