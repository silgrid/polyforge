-- deploy/sql/v0.3.18/probe.sql — structural applied-check of upgrade.sql
-- (agent mail and the agent directory).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        the agents table and conversations.to_agent exist — skip this
--            version
--   nonzero  one or both are missing — apply upgrade.sql
-- A binary carrying this version that created the store wrote both through
-- its Core DDL, so the probe answers 0 there. The column is asked beside
-- the table because CREATE TABLE IF NOT EXISTS in the Core DDL can add the
-- table to an older store, never the column.
SELECT (1 - (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'agents'))
     + (1 - (SELECT COUNT(*) FROM pragma_table_info('conversations') WHERE name = 'to_agent'));
