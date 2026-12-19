-- Migration 052: CSV contact import audit (Lane A, 2026-12-16).
--
-- contact_imports — one row per committed CSV import (generic or
-- Setmore customer export, see src/lib/contactImport.js). COUNTS ONLY:
-- no email addresses, no file name, no headers, no sample rows. The
-- row exists for two reasons:
--   1. the new-account cumulative import cap is enforced by summing
--      imported_count per tenant inside the import transaction
--      (tenant < 7 days: 500 total; < 30 days: 2,000; then per-file);
--   2. an operator can see that an import happened, when, by whom,
--      under which permission-attestation version, and how the rows
--      classified (imported vs each skip reason).
-- Preview writes no row. Imported contacts themselves land in
-- influencers as category 'individual', platform 'csv-import',
-- status 'unvetted', source 'csv-import:setmore' | 'csv-import:generic'.
-- Nothing here sends mail or enrolls anyone in a drip.

CREATE TABLE IF NOT EXISTS contact_imports (
  id                        INTEGER PRIMARY KEY,
  tenant_id                 INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id                   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  source_kind               TEXT NOT NULL CHECK (source_kind IN ('setmore', 'generic')),
  attestation_version       TEXT NOT NULL CHECK (length(attestation_version) BETWEEN 1 AND 100),
  total_rows                INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  imported_count            INTEGER NOT NULL DEFAULT 0 CHECK (imported_count >= 0),
  skipped_invalid           INTEGER NOT NULL DEFAULT 0 CHECK (skipped_invalid >= 0),
  skipped_duplicate_in_file INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicate_in_file >= 0),
  skipped_existing          INTEGER NOT NULL DEFAULT 0 CHECK (skipped_existing >= 0),
  skipped_dead_list         INTEGER NOT NULL DEFAULT 0 CHECK (skipped_dead_list >= 0),
  skipped_unsubscribed      INTEGER NOT NULL DEFAULT 0 CHECK (skipped_unsubscribed >= 0),
  skipped_over_limit        INTEGER NOT NULL DEFAULT 0 CHECK (skipped_over_limit >= 0),
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_contact_imports_tenant
  ON contact_imports (tenant_id, created_at DESC, id DESC);

-- Dedupe lookups compare LOWER(email) within a tenant (import existing
-- check, drip enroll guard); give that an index instead of a scan.
CREATE INDEX IF NOT EXISTS idx_influencers_tenant_email_lower
  ON influencers (tenant_id, LOWER(email));

-- Import dead-list classification matches LOWER(email) so a legacy or
-- manual dead row in a non-canonical case still blocks the address;
-- index that expression instead of scanning the dead list per chunk.
CREATE INDEX IF NOT EXISTS idx_email_dead_list_email_lower
  ON email_dead_list (LOWER(email));
