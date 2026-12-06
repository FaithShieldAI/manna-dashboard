-- Migration 042: allow MULTIPLE connected accounts per platform.
--
-- Migration 020 left connected_socials with UNIQUE (tenant_id, platform),
-- so a tenant could hold only ONE account per platform: connecting a
-- second Instagram/Facebook/etc. silently replaced the first. Real users
-- run several distinct accounts on the same platform (personal, ministry,
-- business), and Michael ordered (2026-12-06) that they be able to
-- connect them all.
--
-- Rebuild with UNIQUE (tenant_id, platform, handle): each distinct handle
-- is its own row; re-connecting the same handle updates that row in place
-- (db.js upsertConnectedSocial keys its ON CONFLICT on the triple).
-- handle gains COLLATE NOCASE so 'CreatorJane' and 'creatorjane' are the
-- same account, matching how the platforms themselves treat handles.
-- Existing rows copy across untouched — under the old constraint there is
-- at most one row per (tenant, platform), so no two rows can collide on
-- the new triple. SQLite cannot alter a UNIQUE constraint in place:
-- rebuild the table, copy rows, swap names (same pattern as 020). Runs
-- inside the migration runner's transaction; no other table references
-- connected_socials.

CREATE TABLE connected_socials_new (
  id               INTEGER PRIMARY KEY,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform         TEXT NOT NULL CHECK (platform IN
                     ('instagram','tiktok','youtube','x','facebook','truth','rumble')),
  handle           TEXT NOT NULL COLLATE NOCASE CHECK (length(handle) BETWEEN 1 AND 80),
  access_token_enc TEXT,  -- encrypted; NULL when the tenant only gave a handle
  refresh_token_enc TEXT, -- encrypted
  expires_at       TEXT,  -- ISO-8601 UTC; NULL when unknown
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tenant_id, platform, handle)
);

INSERT INTO connected_socials_new
  (id, tenant_id, platform, handle, access_token_enc, refresh_token_enc, expires_at, created_at)
SELECT id, tenant_id, platform, handle, access_token_enc, refresh_token_enc, expires_at, created_at
FROM connected_socials;

DROP TABLE connected_socials;
ALTER TABLE connected_socials_new RENAME TO connected_socials;

CREATE INDEX idx_connected_socials_tenant ON connected_socials(tenant_id);
