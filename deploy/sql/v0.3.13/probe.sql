-- deploy/sql/v0.3.13/probe.sql — structural applied-check of upgrade.sql
-- (the project's cap on running work items).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers exactly one value:
--   0        projects has max_running — skip this version
--   nonzero  it does not — apply upgrade.sql
-- A binary carrying this version that created the store already wrote the
-- column through its Core DDL, so the probe answers 0 there.
SELECT 1 - (SELECT COUNT(*) FROM pragma_table_info('projects')
             WHERE name = 'max_running');
