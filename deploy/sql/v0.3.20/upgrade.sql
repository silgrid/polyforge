-- deploy/sql/v0.3.20/upgrade.sql — AIHub in Slack.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row is rewritten.
--
-- The tables may exist already, written by a binary that opened the store
-- first; the columns never do. A person's Slack rows all go with their
-- slack_users row, a post also with its conversation, so deleting a group or
-- a project needs no step of its own.
CREATE TABLE IF NOT EXISTS slack_users (
  user_id  TEXT PRIMARY KEY REFERENCES users(id),
  slack_id TEXT NOT NULL UNIQUE,
  dm       TEXT NOT NULL DEFAULT '',
  event_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_posts (
  user_id         TEXT NOT NULL REFERENCES slack_users(user_id) ON DELETE CASCADE,
  ts              TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, ts)
);
CREATE TABLE IF NOT EXISTS slack_questions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES slack_users(user_id) ON DELETE CASCADE,
  machine_id   TEXT NOT NULL,
  question_id  TEXT NOT NULL,
  work_item_id TEXT NOT NULL,
  text         TEXT NOT NULL,
  options      TEXT NOT NULL DEFAULT '[]',
  ts           TEXT NOT NULL DEFAULT '',
  answer       TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT 'waiting'
               CHECK (state IN ('waiting','answered','refused','notice','gone')),
  UNIQUE (machine_id, question_id)
);
ALTER TABLE conversation_members ADD COLUMN slack_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversation_members ADD COLUMN slack_off INTEGER NOT NULL DEFAULT 0
  CHECK (slack_off IN (0,1));
