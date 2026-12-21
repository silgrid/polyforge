-- deploy/sql/v0.3.17/upgrade.sql — the project settings object and its
-- revision.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: every existing project takes the
-- empty settings object and revision 0; no row is rewritten.
ALTER TABLE projects ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
ALTER TABLE projects ADD COLUMN settings_rev INTEGER NOT NULL DEFAULT 0;
