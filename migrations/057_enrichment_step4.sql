-- Step 4 enrichment after collection (prep 2026-12-21). Live max 056; 057 next.
-- Kept leads only. Site name / status filled from the existing $0-AI
-- site fetch; unknown stays NULL. Separate first-run OK for this lane.
ALTER TABLE automation_pool_contacts ADD COLUMN site_name TEXT;
ALTER TABLE automation_pool_contacts ADD COLUMN enriched_at TEXT;
ALTER TABLE automation_pool_contacts ADD COLUMN enrich_status TEXT;
-- Transient fetch failure retries once next day (v2): attempts counts
-- real fetches; enrich_retry_day is the Pacific day it may retry.
-- Second failure is final no_data. skipped_unsafe_host is final.
ALTER TABLE automation_pool_contacts ADD COLUMN enrich_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_pool_contacts ADD COLUMN enrich_retry_day TEXT;
ALTER TABLE automation_settings ADD COLUMN enrich_first_run_ok_at TEXT;
ALTER TABLE automation_settings ADD COLUMN enrich_first_run_ok_by TEXT;
CREATE INDEX IF NOT EXISTS idx_pool_contacts_enrich ON automation_pool_contacts(tenant_id, enriched_at);
-- Metering per run: tokens/model/cost, metered or not, counts only.
-- Enrichment calls no model: 0 tokens, none-no-ai, 0 cents, metered.
CREATE TABLE IF NOT EXISTS automation_enrich_runs(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 instruction_id INTEGER NOT NULL REFERENCES automation_instructions(id),
 run_day TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0,
 enriched INTEGER NOT NULL DEFAULT 0, no_data INTEGER NOT NULL DEFAULT 0,
 skipped INTEGER NOT NULL DEFAULT 0, new_found INTEGER NOT NULL DEFAULT 0,
 added INTEGER NOT NULL DEFAULT 0, gated_json TEXT NOT NULL DEFAULT '{}',
 tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
 ai_model TEXT, ai_cost_cents INTEGER NOT NULL DEFAULT 0,
 metered INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX IF NOT EXISTS idx_enrich_runs_day ON automation_enrich_runs(tenant_id, run_day);
