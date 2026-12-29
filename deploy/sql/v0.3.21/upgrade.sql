-- deploy/sql/v0.3.21/upgrade.sql — people's comments on work items and
-- memories.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row is rewritten.
--
-- The table exists already when a rollback left it, or when a binary that
-- opened the store first wrote it. A comment goes with its work item or
-- memory, so deleting a project needs no step of its own.
CREATE TABLE IF NOT EXISTS thread_comments (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  work_item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  memory_id    TEXT REFERENCES memories(id) ON DELETE CASCADE,
  author       TEXT NOT NULL REFERENCES users(id),
  ai_drafted   INTEGER NOT NULL DEFAULT 0 CHECK (ai_drafted IN (0,1)),
  body         TEXT NOT NULL,
  reply_to     TEXT REFERENCES thread_comments(id),
  created_at   TEXT NOT NULL,
  CHECK ((work_item_id IS NULL) <> (memory_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_thread_comments_wi ON thread_comments(work_item_id, seq) WHERE work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_thread_comments_memory ON thread_comments(memory_id, seq) WHERE memory_id IS NOT NULL;
