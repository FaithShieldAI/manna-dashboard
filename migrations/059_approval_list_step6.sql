-- Step 6 approval list v2 (prep 2026-12-22; v1 2026-12-21). Live+Step5 max 058; 059 next.
-- One daily list: social drafts + social posts + every email to be
-- sent, shown full. Approve marks approved/queued ONLY: this package
-- builds no email sending and no posting execution, so nothing can
-- leave from an approval. Full recipient addresses are never stored
-- here: only a count plus a masked sample of at most 3
-- (j***@example.com, JSON array) for the owner/admin sanity check.
-- Approving a Scribe email draft on this list queues it only: no
-- scribeCarry, no Email-tab campaign record, nothing sent.
CREATE TABLE IF NOT EXISTS automation_email_drafts(
 id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL,
 subject TEXT NOT NULL, body TEXT NOT NULL,
 recipient_count INTEGER NOT NULL DEFAULT 0,
 recipient_sample_masked TEXT NOT NULL DEFAULT '[]',
 source TEXT NOT NULL DEFAULT 'automation',
 status TEXT NOT NULL DEFAULT 'pooled'
  CHECK(status IN ('pooled','approved_queued','discarded')),
 edited INTEGER NOT NULL DEFAULT 0,
 run_day TEXT,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 decided_at TEXT, decided_by TEXT);
CREATE INDEX IF NOT EXISTS idx_email_drafts_tenant
 ON automation_email_drafts(tenant_id, status, created_at);
