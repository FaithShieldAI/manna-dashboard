-- Step 3 daily scheduled collection (prep 2026-12-21). Live max 054; 055 next.
-- Settings already hold ceiling 250 / spend cap NULL (= do not run) /
-- weekdays_only / contact_type 'none'. First run waits for Michael's OK.
ALTER TABLE automation_settings ADD COLUMN first_run_ok_at TEXT;
ALTER TABLE automation_settings ADD COLUMN first_run_ok_by TEXT;
CREATE TABLE IF NOT EXISTS automation_collect_runs(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 instruction_id INTEGER NOT NULL REFERENCES automation_instructions(id),
 run_day TEXT NOT NULL, found INTEGER NOT NULL DEFAULT 0,
 vetted INTEGER NOT NULL DEFAULT 0,
 tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
 ai_model TEXT, ai_cost_cents INTEGER NOT NULL DEFAULT 0,
 metered INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(tenant_id, instruction_id, run_day));
-- Holding pool: addresses live here only, never in logs or audit detail.
CREATE TABLE IF NOT EXISTS automation_pool_contacts(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 pool_item_id INTEGER NOT NULL REFERENCES automation_pool_items(id),
 email TEXT NOT NULL, vetted INTEGER NOT NULL DEFAULT 0, gated_reason TEXT,
 status TEXT NOT NULL DEFAULT 'pooled' CHECK(status IN ('pooled','kept','discarded')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX IF NOT EXISTS idx_pool_contacts_email ON automation_pool_contacts(tenant_id, email, status);
