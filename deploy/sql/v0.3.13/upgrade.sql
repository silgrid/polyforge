-- deploy/sql/v0.3.13/upgrade.sql — the project's cap on running work
-- items.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: every existing project takes the
-- default cap of 8; no row is rewritten and nothing here depends on another
-- version of the same release.
ALTER TABLE projects ADD COLUMN max_running INTEGER NOT NULL DEFAULT 8
  CHECK (max_running BETWEEN 1 AND 1000);
