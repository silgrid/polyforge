-- deploy/sql/v0.3.0/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (group conversations, polyforge#288).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The old binary knows
-- direct conversations only, so the groups the new version created in the
-- window go — their messages, their member rows, then the rows — and the
-- table is rebuilt back to the direct-only shape with every direct row
-- copied unchanged. A group outlives no rollback: drain group use before a
-- later manual one (a person's own stop-the-service operation). Delete
-- this file with the release window's other rollback files.
DELETE FROM messages
 WHERE conversation_id IN (SELECT id FROM conversations WHERE kind = 'group');
DELETE FROM conversation_members
 WHERE conversation_id IN (SELECT id FROM conversations WHERE kind = 'group');
CREATE TABLE conversations_v024 (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct')),
  direct_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
INSERT INTO conversations_v024 (id, kind, direct_key, created_at)
  SELECT id, kind, direct_key, created_at FROM conversations WHERE kind = 'direct';
DROP TABLE conversations;
ALTER TABLE conversations_v024 RENAME TO conversations;
