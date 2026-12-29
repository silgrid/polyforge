-- deploy/sql/v0.3.22/probe.sql — structural applied-check of upgrade.sql
-- (work items in Jira).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        the three tables are there — skip this version
--   nonzero  one is missing — apply upgrade.sql
SELECT 3 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table'
               AND name IN ('jira_users', 'jira_projects', 'jira_issues'));
