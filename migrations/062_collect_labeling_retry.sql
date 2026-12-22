-- Step: collection labeling + zero retry (prep 2026-12-22). Live max 061.
-- Rebuild runs table: drop UNIQUE(tenant,instruction,day) so a zero or
-- error attempt can retry later same day (code bounds attempts at 3,
-- nonzero ends the day). Add outcome found/zero/error. Existing rows
-- kept, outcome backfilled from found. Pool rows untouched: the empty
-- Dec 22 item stays for Michael to Discard, no silent delete.
CREATE TABLE automation_collect_runs_new(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 instruction_id INTEGER NOT NULL REFERENCES automation_instructions(id),
 run_day TEXT NOT NULL, found INTEGER NOT NULL DEFAULT 0,
 vetted INTEGER NOT NULL DEFAULT 0,
 tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
 ai_model TEXT, ai_cost_cents INTEGER NOT NULL DEFAULT 0,
 metered INTEGER NOT NULL DEFAULT 0,
 outcome TEXT NOT NULL DEFAULT 'zero' CHECK(outcome IN ('found','zero','error')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
INSERT INTO automation_collect_runs_new(id,tenant_id,instruction_id,run_day,found,vetted,tokens_in,tokens_out,ai_model,ai_cost_cents,metered,outcome,created_at)
 SELECT id,tenant_id,instruction_id,run_day,found,vetted,tokens_in,tokens_out,ai_model,ai_cost_cents,metered,
 CASE WHEN found>0 THEN 'found' ELSE 'zero' END, created_at FROM automation_collect_runs;
DROP TABLE automation_collect_runs;
ALTER TABLE automation_collect_runs_new RENAME TO automation_collect_runs;
CREATE INDEX IF NOT EXISTS idx_collect_runs_tenant_day ON automation_collect_runs(tenant_id, run_day, instruction_id);
