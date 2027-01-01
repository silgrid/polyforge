-- deploy/sql/v0.3.25/probe.sql — structural applied-check of upgrade.sql
-- (shared_items kind includes automation).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        shared_items allows 'automation' — skip this version
--   nonzero  shared_items lacks 'automation' — apply upgrade.sql
SELECT 1 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table'
               AND name = 'shared_items'
               AND sql LIKE '%''automation''%');
