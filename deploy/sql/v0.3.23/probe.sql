-- deploy/sql/v0.3.23/probe.sql — structural applied-check of upgrade.sql
-- (people's comments in Jira).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        jira_comments is there — skip this version
--   nonzero  it is missing — apply upgrade.sql
SELECT 1 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name = 'jira_comments');
