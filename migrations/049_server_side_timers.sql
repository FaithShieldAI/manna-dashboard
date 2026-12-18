-- Migration 049: server-side timers (2026-12-17, Michael's order:
-- kill the keep-warm, build the rest server-side). Local only until
-- Michael approves a deploy and each gate is flipped on the host.
--
--   ab_sync_state      one row: last Armor Bearer pull outcome inside
--                      Manna (src/lib/abSyncPull.js). Consecutive
--                      failures are counted here, replacing the state
--                      file the Muse cron kept. At 12 straight
--                      failures the pull emails Michael once
--                      (alert_status sent/stubbed records that the
--                      crossing alert was attempted; stubbed = no
--                      working mail pipe, retry owed once SES is
--                      wired) and the morning read carries the
--                      failure line. A successful pull clears the
--                      count and the alert record, so a later run of
--                      12 alerts again.
--   signup_alert_state one row per user the house has been alerted
--                      about (instant path in register, or the
--                      backstop in src/lib/signupAlertBackstop.js).
--                      status sent = a real provider accepted it;
--                      stubbed = no working mail pipe, retry owed;
--                      seen = existed before the backstop first ran,
--                      never alerted by the backstop (no flood).
--   signup_alert_backstop_state
--                      one row, written the first time the gated
--                      backstop runs: the explicit seeding marker.
--                      cutoff_user_id is the highest user id that
--                      already existed (and was past the instant
--                      path's grace window) at seeding; the backstop
--                      never alerts or queues a user at or below the
--                      cutoff. The instant path writes only
--                      signup_alert_state rows, so it can never
--                      satisfy or skip this marker: turning the gate
--                      on after instant rows already exist still
--                      seeds, and old users never flood or queue.

CREATE TABLE IF NOT EXISTS ab_sync_state (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_ok_at           TEXT,
  last_failed_at       TEXT,
  last_error           TEXT CHECK (last_error IS NULL OR length(last_error) <= 300),
  alert_status         TEXT CHECK (alert_status IS NULL OR alert_status IN ('sent', 'stubbed')),
  alert_attempted_at   TEXT,
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS signup_alert_state (
  user_id    INTEGER PRIMARY KEY CHECK (user_id > 0),
  status     TEXT NOT NULL CHECK (status IN ('sent', 'stubbed', 'seen')),
  source     TEXT NOT NULL CHECK (source IN ('instant', 'backstop', 'seed')),
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS signup_alert_backstop_state (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  seeded_at      TEXT NOT NULL,
  cutoff_user_id INTEGER NOT NULL DEFAULT 0 CHECK (cutoff_user_id >= 0)
);
