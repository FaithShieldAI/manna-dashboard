-- Step A Decisions screen (prep 2026-12-20). Live max 052 (cf0cb1e, Dec 19); 053 is next. contact_type default 'none': nobody contacted until Michael chooses.
CREATE TABLE IF NOT EXISTS automation_instructions(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, words TEXT NOT NULL CHECK(length(words) BETWEEN 1 AND 500),
 status TEXT NOT NULL DEFAULT 'paused' CHECK(status IN ('paused','active','removed')),
 version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE IF NOT EXISTS automation_pool_items(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, instruction_id INTEGER NOT NULL REFERENCES automation_instructions(id),
 found INTEGER NOT NULL DEFAULT 0, vetted INTEGER NOT NULL DEFAULT 0, gated_json TEXT NOT NULL DEFAULT '{}',
 sample_masked TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pooled' CHECK(status IN ('pooled','kept','discarded')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), decided_at TEXT);
CREATE TABLE IF NOT EXISTS automation_audit(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE IF NOT EXISTS automation_settings(
 tenant_id INTEGER PRIMARY KEY, daily_ceiling INTEGER NOT NULL DEFAULT 250,
 ai_spend_cap_cents INTEGER, weekdays_only INTEGER NOT NULL DEFAULT 1,
 contact_type TEXT NOT NULL DEFAULT 'none' CHECK(contact_type IN ('none','public_email','contact_form','handle_only','business_email')));
