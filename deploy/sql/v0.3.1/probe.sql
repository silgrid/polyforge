-- deploy/sql/v0.3.1/probe.sql — structural applied-check of upgrade.sql
-- (the AIHub workflow registry, polyforge#286 dev.31).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers exactly one value:
--   0        the three registry tables, workflows.project_id and
--            work_items.lane_pin exist — skip this version (run-once)
--   nonzero  one of them is missing — apply upgrade.sql
-- A dev.31 binary opening a store without this version creates the three
-- (empty) tables itself (its Core DDL is CREATE TABLE IF NOT EXISTS) but
-- never the column, so such a store still answers 1 here. No bookkeeping
-- table is written: the probe is purely structural.
SELECT (3 - (SELECT COUNT(*) FROM sqlite_master
              WHERE type = 'table'
                AND name IN ('workflows', 'workflow_versions', 'workflow_installs')))
     + (1 - (SELECT COUNT(*) FROM pragma_table_info('workflows')
              WHERE name = 'project_id'))
     + (1 - (SELECT COUNT(*) FROM pragma_table_info('work_items')
              WHERE name = 'lane_pin'));
