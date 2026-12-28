-- deploy/sql/v0.3.20/probe.sql — structural applied-check of upgrade.sql
-- (AIHub in Slack).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        conversation_members has slack_seq — skip this version
--   nonzero  it does not — apply upgrade.sql
-- The column, not the new tables: a binary carrying this version that opened
-- an older store wrote the tables through its Core DDL, never the columns.
SELECT 1 - (SELECT COUNT(*) FROM pragma_table_info('conversation_members')
             WHERE name = 'slack_seq');
