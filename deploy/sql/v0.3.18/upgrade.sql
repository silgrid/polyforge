-- deploy/sql/v0.3.18/upgrade.sql — agent mail and the agent directory.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Letters between agents live in the two chat
-- tables: a round of them is a conversation of the new kind 'agent', which
-- has no direct_key, no name and no conversation_members row.
--
-- conversations gains the kind and its four columns under one CHECK that
-- keeps every direct and group row exactly as it was. SQLite cannot widen a
-- CHECK in place, so the table is rebuilt (create, copy, drop, rename) and
-- every row copied unchanged; conversation_members is not touched and
-- messages only gains columns (their REFERENCES conversations(id) name the
-- rebuilt table by name). The runner's connection has foreign_keys OFF, as
-- for v0.3.0; under foreign_keys ON the DROP refuses and the whole
-- transaction applies nothing.
--
-- agents: IF NOT EXISTS, as a binary carrying this version may have added
-- the empty table to the store through its Core DDL.
CREATE TABLE conversations_v0318 (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group','agent')),
  direct_key TEXT UNIQUE,
  name       TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  from_agent TEXT,
  to_user    TEXT REFERENCES users(id),
  to_agent   TEXT,
  done_at    TEXT,
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL AND name IS NULL AND created_by IS NULL)
      OR (kind = 'group' AND direct_key IS NULL AND name IS NOT NULL AND created_by IS NOT NULL)
      OR (kind = 'agent' AND direct_key IS NULL AND name IS NULL AND created_by IS NOT NULL AND to_user IS NOT NULL)),
  CHECK (kind = 'agent' OR (from_agent IS NULL AND to_user IS NULL AND to_agent IS NULL AND done_at IS NULL))
);
INSERT INTO conversations_v0318 (id, kind, direct_key, name, created_by, created_at)
  SELECT id, kind, direct_key, name, created_by, created_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_v0318 RENAME TO conversations;
CREATE INDEX idx_conversations_created_by ON conversations(created_by);
CREATE INDEX idx_conversations_to_user ON conversations(to_user);
ALTER TABLE messages ADD COLUMN from_agent TEXT;
ALTER TABLE messages ADD COLUMN from_start INTEGER NOT NULL DEFAULT 0 CHECK (from_start IN (0,1));
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
ALTER TABLE messages ADD COLUMN undelivered_at TEXT;
ALTER TABLE messages ADD COLUMN bounced_at TEXT;
ALTER TABLE messages ADD COLUMN ai_drafted INTEGER NOT NULL DEFAULT 0 CHECK (ai_drafted IN (0,1));
CREATE INDEX idx_messages_mail_pending ON messages(conversation_id)
  WHERE from_agent IS NOT NULL AND delivered_at IS NULL AND bounced_at IS NULL;
CREATE TABLE IF NOT EXISTS agents (
  id             TEXT PRIMARY KEY,
  machine_id     TEXT NOT NULL REFERENCES machines(id),
  project_ids    TEXT NOT NULL DEFAULT '[]',
  name           TEXT NOT NULL DEFAULT '',
  auto_name      TEXT NOT NULL DEFAULT '',
  public         INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0,1)),
  harness        TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  last_active_at TEXT NOT NULL,
  closed_at      TEXT
);
