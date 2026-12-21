-- deploy/sql/v0.3.17/probe.sql — structural applied-check of upgrade.sql
-- (the project settings object and its revision).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        projects has both columns — skip this version
--   nonzero  one or both are missing — apply upgrade.sql
-- A binary carrying this version that created the store wrote both columns
-- through its Core DDL, so the probe answers 0 there.
SELECT 2 - (SELECT COUNT(*) FROM pragma_table_info('projects')
             WHERE name IN ('settings', 'settings_rev'));
