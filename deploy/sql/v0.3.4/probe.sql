-- deploy/sql/v0.3.4/probe.sql — structural applied-check of upgrade.sql
-- (run notes).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers exactly one value:
--   0        the table and its state index exist — skip this version
--   nonzero  one of them is missing — apply upgrade.sql
-- A binary carrying this version that opened the store first already
-- created both through its Core DDL (IF NOT EXISTS), so the probe answers
-- 0 there and the window applies nothing.
SELECT (1 - (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'wi_notes'))
     + (1 - (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_wi_notes_state'));
