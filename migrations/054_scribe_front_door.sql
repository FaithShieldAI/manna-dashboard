-- Step 2 Scribe front door (prep 2026-12-21). Live max 053; 054 next.
-- Proposed collector jobs sit paused, confirmed_at NULL, until user says yes.
ALTER TABLE automation_instructions ADD COLUMN job_json TEXT;
ALTER TABLE automation_instructions ADD COLUMN confirmed_at TEXT;
CREATE TABLE IF NOT EXISTS automation_preferences(
 tenant_id INTEGER PRIMARY KEY, platforms TEXT, tone TEXT,
 frequency TEXT, time_of_day TEXT,
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
