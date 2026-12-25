-- deploy/sql/v0.3.18/rollback.sql — the reverse of upgrade.sql (agent mail
-- and the agent directory).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped and foreign_keys OFF;
-- it is also the manual rollback before an older AIHub is deployed. The
-- older binary knows no agent mail: every round goes with its letters, the
-- directory goes, and what people wrote to each other stays — with its
-- members and read cursors, without the AI-drafted mark. conversations is
-- rebuilt in its v0.3.0 shape.
DELETE FROM messages
 WHERE conversation_id IN (SELECT id FROM conversations WHERE kind = 'agent');
DELETE FROM conversations WHERE kind = 'agent';
DROP INDEX IF EXISTS idx_messages_mail_pending;
DROP INDEX IF EXISTS idx_conversations_created_by;
DROP INDEX IF EXISTS idx_conversations_to_user;
ALTER TABLE messages DROP COLUMN ai_drafted;
ALTER TABLE messages DROP COLUMN bounced_at;
ALTER TABLE messages DROP COLUMN undelivered_at;
ALTER TABLE messages DROP COLUMN delivered_at;
ALTER TABLE messages DROP COLUMN from_start;
ALTER TABLE messages DROP COLUMN from_agent;
DROP TABLE IF EXISTS agents;
CREATE TABLE conversations_v030 (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group')),
  direct_key TEXT UNIQUE,
  name       TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL AND name IS NULL AND created_by IS NULL)
      OR (kind = 'group' AND direct_key IS NULL AND name IS NOT NULL AND created_by IS NOT NULL))
);
INSERT INTO conversations_v030 (id, kind, direct_key, name, created_by, created_at)
  SELECT id, kind, direct_key, name, created_by, created_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_v030 RENAME TO conversations;
