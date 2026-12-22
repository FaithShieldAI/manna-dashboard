-- Step 7 open agents to all customers (prep 2026-12-21).
-- Live+Step5+Step6 max 059; 060 next. Heavy plans first.
-- Per-customer opt-in: agents_enabled defaults 0 (OFF) for every
-- customer; the env kill switches also stay OFF. The house row, if it
-- exists, is enabled so Michael's own lanes keep their current shape;
-- house is also exempt in code. Each customer keeps their own
-- settings/jobs/cap/first-run OKs: those rows are already tenant-keyed
-- (migrations 053-059), this only adds the per-customer switch.
ALTER TABLE automation_settings ADD COLUMN agents_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_settings ADD COLUMN agents_enabled_at TEXT;
ALTER TABLE automation_settings ADD COLUMN agents_enabled_by TEXT;
UPDATE automation_settings SET agents_enabled=1 WHERE tenant_id=1;
