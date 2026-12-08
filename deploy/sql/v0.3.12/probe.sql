-- deploy/sql/v0.3.12/probe.sql — structural applied-check of upgrade.sql
-- (the feedback intake's installs and reports).
--
-- deploy.sh executes this read-only against the live database BEFORE the
-- switch window; `pf aihub migrate` runs it inside its transaction. The
-- FINAL statement answers exactly one value:
--   0        both tables exist — skip this version
--   nonzero  one of them is missing — apply upgrade.sql
-- A binary carrying this version that opened the store first already
-- created both through its Core DDL (they are IF NOT EXISTS), so the
-- probe answers 0 there and the window applies nothing.
SELECT 2 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name IN ('feedback_installs', 'feedback_reports'));
