-- deploy/sql/v0.3.23/upgrade.sql — people's comments in Jira.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row is rewritten.
--
-- The table may exist already, written by a binary that opened the store
-- first. A row goes with its comment, so deleting a project needs no step of
-- its own.
CREATE TABLE IF NOT EXISTS jira_comments (
  comment_id TEXT PRIMARY KEY REFERENCES thread_comments(id) ON DELETE CASCADE,
  sent       INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0,1)),
  retry_at   TEXT NOT NULL DEFAULT '',
  error      TEXT NOT NULL DEFAULT ''
);
