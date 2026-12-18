-- Migration 051: disable-only user flag (2026-12-18, Michael's order).
-- disabled_at NULL = enabled (every existing user). Set = login refused,
-- sessions refused, password reset refused. No rows deleted. Undo:
-- UPDATE users SET disabled_at = NULL WHERE id = ?;
ALTER TABLE users ADD COLUMN disabled_at TEXT;
