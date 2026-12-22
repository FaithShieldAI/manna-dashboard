-- Social drafter real metering (prep 2026-12-22). Stack max 060
-- (Step 7 v2); 061 next. calls = model calls made that run.
-- cost_known = 1 only when ai_cost_cents is a real priced figure;
-- 0 means dollar cost unknown, never $0 proof. Old rows: metered
-- rows carried a reported cost, unmetered rows did not.
ALTER TABLE automation_social_runs ADD COLUMN calls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_social_runs ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 0;
UPDATE automation_social_runs SET cost_known=metered;
