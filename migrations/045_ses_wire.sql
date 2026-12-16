-- D2RM Dashboard SaaS — Migration 045: Amazon SES sending wire hardening
-- (Michael's order, 2026-12-15; follow-up chain step 2)
--
-- Manna sending runs through Amazon SES only. This migration builds the
-- durable outbox the SES sender worker drains. The gates are in the
-- schema where they can be, and in src/lib/sesWire.js where they cannot:
--
--   ses_outbox      — one row per approved email. Nothing enters without
--                     an approval reference, an approver, a template key,
--                     a consent basis (service | consented_marketing)
--                     and a verification result of exactly 'Good'.
--                     dedupe_key is UNIQUE: a repeat send is refused by
--                     the database itself, not by convention.
--                     status: queued -> sending -> sent | failed, or
--                     refused (dead-listed before the send happened).
--   email_dead_list — addresses that must never be mailed again:
--                     permanent bounce, complaint, unsubscribe, manual.
--                     Forever: there is no delete path in the code.
--   ses_events      — append-only log of wire events (enqueue, refusal,
--                     sent, bounce, complaint, delivery...). PII is
--                     minimized: recipients are stored as a SHA-256 hash
--                     of the normalized address, never the address, and
--                     no subject or body is ever logged here.
--
-- Migration 044 is reserved for the Neon read-only pipe (parallel work);
-- the runner applies by set difference, so the gap is safe.

CREATE TABLE IF NOT EXISTS ses_outbox (
  id                  INTEGER PRIMARY KEY,
  dedupe_key          TEXT NOT NULL UNIQUE CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  to_email            TEXT NOT NULL CHECK (length(to_email) BETWEEN 3 AND 254),
  subject             TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 500),
  text_body           TEXT NOT NULL DEFAULT '',
  html_body           TEXT NOT NULL DEFAULT '',
  template_key        TEXT NOT NULL CHECK (length(template_key) BETWEEN 1 AND 100),
  campaign            TEXT CHECK (campaign IS NULL OR length(campaign) BETWEEN 1 AND 100),
  consent_basis       TEXT NOT NULL CHECK (consent_basis IN ('service', 'consented_marketing')),
  verification_status TEXT NOT NULL CHECK (verification_status = 'Good'),
  approval_ref        TEXT NOT NULL CHECK (length(approval_ref) BETWEEN 1 AND 200),
  approved_by         TEXT NOT NULL CHECK (length(approved_by) BETWEEN 1 AND 100),
  status              TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'refused')),
  ses_message_id      TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error               TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  claimed_at          TEXT,
  sent_at             TEXT
);
CREATE INDEX IF NOT EXISTS idx_ses_outbox_status_created
  ON ses_outbox (status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_ses_outbox_to_email
  ON ses_outbox (to_email, status);
CREATE INDEX IF NOT EXISTS idx_ses_outbox_message_id
  ON ses_outbox (ses_message_id);

CREATE TABLE IF NOT EXISTS email_dead_list (
  id         INTEGER PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  reason     TEXT NOT NULL CHECK (reason IN ('bounce', 'complaint', 'unsubscribe', 'manual')),
  source     TEXT NOT NULL DEFAULT 'ses' CHECK (length(source) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_email_dead_list_reason
  ON email_dead_list (reason, created_at);

CREATE TABLE IF NOT EXISTS ses_events (
  id             INTEGER PRIMARY KEY,
  event_type     TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 60),
  ses_message_id TEXT,
  email_hash     TEXT CHECK (email_hash IS NULL OR length(email_hash) = 64),
  template_key   TEXT,
  campaign       TEXT,
  detail_json    TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_ses_events_type_time
  ON ses_events (event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ses_events_message_id
  ON ses_events (ses_message_id);
