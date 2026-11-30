-- deploy/sql/v0.2.5/upgrade.sql — group conversations (polyforge#288).
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window as ONE SQLite
-- transaction (see docs/upgrade.md). The conversations table gains the
-- 'group' kind, a nullable direct_key (a group has no user pair), and the
-- group's name and creator, under one CHECK that keeps every direct row
-- exactly as it was. SQLite cannot widen a CHECK in place, so the table is
-- rebuilt (SQLite's documented create-copy-drop-rename procedure): every
-- existing row is copied unchanged — the same id, kind, direct_key and
-- created_at — and conversation_members / messages are not touched (their
-- REFERENCES conversations(id) name the rebuilt table by name). The
-- runner's connection has foreign_keys OFF (python's sqlite3 default, as
-- in deploy.sh); under foreign_keys ON the DROP refuses on the first
-- member row and the whole transaction applies nothing.
CREATE TABLE conversations_v025 (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group')),
  direct_key TEXT UNIQUE,
  name       TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL AND name IS NULL AND created_by IS NULL)
      OR (kind = 'group' AND direct_key IS NULL AND name IS NOT NULL AND created_by IS NOT NULL))
);
INSERT INTO conversations_v025 (id, kind, direct_key, created_at)
  SELECT id, kind, direct_key, created_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_v025 RENAME TO conversations;
