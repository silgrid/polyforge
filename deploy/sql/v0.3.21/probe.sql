-- deploy/sql/v0.3.21/probe.sql — structural applied-check of upgrade.sql
-- (comments on work items and memories).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers one value:
--   0        both indexes of thread_comments are there — skip this version
--   nonzero  one is missing — apply upgrade.sql
-- The indexes, not the table: the rollback keeps the table and its comments.
SELECT 2 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'index'
               AND name IN ('idx_thread_comments_wi', 'idx_thread_comments_memory'));
