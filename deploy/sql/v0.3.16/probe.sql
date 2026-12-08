-- deploy/sql/v0.3.16/probe.sql — structural applied-check of upgrade.sql
-- (run notes without a person's conclusion).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers exactly one value:
--   0        wi_notes exists without resolution_reason — skip this version
--   nonzero  it carries the column, or the table is missing (v0.3.4 creates
--            it in the same run, in the old shape) — apply upgrade.sql
-- A binary carrying this version that created the store already wrote the
-- new shape through its Core DDL, so the probe answers 0 there.
SELECT (1 - (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'wi_notes'))
     + (SELECT COUNT(*) FROM pragma_table_info('wi_notes') WHERE name = 'resolution_reason');
