-- deploy/sql/v0.3.24/probe.sql — structural applied-check of upgrade.sql
-- (shared agents, skills and workflows).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        shared_items is there — skip this version
--   nonzero  it is missing — apply upgrade.sql
SELECT 2 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table'
               AND name IN ('shared_items', 'agent_starts'));
