-- D2RM Dashboard SaaS — Migration 044: Neon read-only pipe snapshots
-- (Michael's order, 2026-12-15; follow-up chain Step 1)
--
-- The pipe (src/lib/agents/neonPipe.js) runs one aggregate SELECT
-- against the FaithShield Neon database through Neon's serverless HTTP
-- SQL API, server-side inside Manna, and stores the result here: one
-- row per refresh, integer counts only. No names, no emails, no ids
-- are ever pulled from Neon or stored in this table.
--
-- The morning read reads the newest snapshot synchronously; it never
-- touches the network during compile. A snapshot older than 60 minutes
-- is shown stamped stale, and a failed refresh is recorded in
-- agent_runs (agent 'neon_pipe', status 'feed_down', migration 043)
-- so the section can say feed down plainly with the last true counts.
--
-- Coordination note: the SES wire work also claimed version 044 on
-- 2026-12-15. The migration runner refuses duplicate versions, so at
-- merge one of the two must renumber (this file's table is
-- neon_snapshots only; nothing else here depends on the number).

CREATE TABLE IF NOT EXISTS neon_snapshots (
  id          INTEGER PRIMARY KEY,
  captured_at TEXT NOT NULL, -- ISO time the counts were read from Neon
  counts_json TEXT NOT NULL  -- aggregate integer counts only, no PII
);
CREATE INDEX IF NOT EXISTS idx_neon_snapshots_captured
  ON neon_snapshots (captured_at DESC);
