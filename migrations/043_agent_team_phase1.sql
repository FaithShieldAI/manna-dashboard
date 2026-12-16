-- D2RM Dashboard SaaS — Migration 043: Manna Agent Team Phase 1
-- (Michael's order, 2026-12-15; plan: MANNA-AGENT-TEAM-PLAN-2026-12-15)
--
-- Phase 1 roster: 1 Morning Numbers, 2 Health and Self-Repair,
-- 10 Signup Watcher lookers summary, 13 Project Manager morning compile.
-- The agents live inside Manna on its own host and schedule. They are
-- read-only against product data; the only tables they write are the
-- three below. Nothing auto-sends or publishes.
--
--   agent_runs      — one row per agent cycle: who ran, when, outcome
--                     (ok / feed_down / error), and a JSON detail. This
--                     is how silence is detected: no recent row for an
--                     agent is itself the alarm, never treated as health.
--   morning_reads   — the Project Manager's compiled morning read, one
--                     row per tenant per day (upserted; recompiling the
--                     same day replaces the payload, never duplicates).
--   agent_decisions — the short decision list waiting on Michael.
--                     Agents add and report; only Michael closes one
--                     (through the house-only route), never an agent.

CREATE TABLE IF NOT EXISTS agent_runs (
  id          INTEGER PRIMARY KEY,
  agent       TEXT NOT NULL CHECK (length(agent) BETWEEN 1 AND 60),
  status      TEXT NOT NULL CHECK (status IN ('ok', 'feed_down', 'error')),
  started_at  TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_time
  ON agent_runs (agent, finished_at DESC);

CREATE TABLE IF NOT EXISTS morning_reads (
  id           INTEGER PRIMARY KEY,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  read_date    TEXT NOT NULL, -- YYYY-MM-DD (UTC compile day)
  payload_json TEXT NOT NULL,
  compiled_at  TEXT NOT NULL,
  UNIQUE (tenant_id, read_date)
);
CREATE INDEX IF NOT EXISTS idx_morning_reads_tenant_date
  ON morning_reads (tenant_id, read_date DESC);

CREATE TABLE IF NOT EXISTS agent_decisions (
  id         INTEGER PRIMARY KEY,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title      TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  detail     TEXT,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_decisions_tenant_status
  ON agent_decisions (tenant_id, status, created_at);
