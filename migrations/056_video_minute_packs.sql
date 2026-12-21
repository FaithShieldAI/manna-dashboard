-- Migration 056: buy-more video minute packs (prep 2026-12-21).
-- One row per PAID Stripe one-time checkout for a 10-minute pack.
-- stripe_session_id UNIQUE makes webhook redelivery idempotent.
-- month_key is the calendar month the minutes belong to; packs do
-- not roll over. No wallet/auto-reload state is stored here.
CREATE TABLE IF NOT EXISTS video_minute_packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  month_key TEXT NOT NULL,
  minutes INTEGER NOT NULL DEFAULT 10,
  amount_cents INTEGER NOT NULL DEFAULT 5000,
  stripe_session_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_video_packs_tenant_month
  ON video_minute_packs (tenant_id, month_key);
