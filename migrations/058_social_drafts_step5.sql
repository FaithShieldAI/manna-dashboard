-- Step 5 social draft maker (prep 2026-12-21). Live max 057; 058 next.
-- Drafts only: nothing posts. Separate first-run OK for this lane.
-- The program the user is promoting lives with the Scribe posting
-- preferences (platforms/tone/frequency/time_of_day, migration 054).
ALTER TABLE automation_preferences ADD COLUMN program TEXT;
ALTER TABLE automation_settings ADD COLUMN social_first_run_ok_at TEXT;
ALTER TABLE automation_settings ADD COLUMN social_first_run_ok_by TEXT;
CREATE TABLE IF NOT EXISTS automation_social_drafts(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 program TEXT NOT NULL, platform TEXT NOT NULL, body TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pooled'
  CHECK(status IN ('pooled','approved_queued','discarded')),
 edited INTEGER NOT NULL DEFAULT 0,
 run_day TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 decided_at TEXT, decided_by TEXT);
CREATE INDEX IF NOT EXISTS idx_social_drafts_tenant
 ON automation_social_drafts(tenant_id, status, run_day);
-- Metering per run: tokens/model/cost, metered or unmetered, counts
-- only. Unmetered is stated, never dressed as $0 proof.
CREATE TABLE IF NOT EXISTS automation_social_runs(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 run_day TEXT NOT NULL, drafted INTEGER NOT NULL DEFAULT 0,
 gated_json TEXT NOT NULL DEFAULT '{}',
 tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
 ai_model TEXT, ai_cost_cents INTEGER NOT NULL DEFAULT 0,
 metered INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(tenant_id, run_day));
