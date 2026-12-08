-- deploy/sql/v0.3.12/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (the feedback intake's installs and reports).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. Both tables go with
-- the reports and screenshots written inside the failed window; the work
-- items and comments the intake filed stay, as ordinary rows the older
-- binary reads. Delete this file with the release window's other rollback
-- files.
DROP INDEX IF EXISTS idx_feedback_reports_install;
DROP INDEX IF EXISTS idx_feedback_reports_sig;
DROP TABLE IF EXISTS feedback_reports;
DROP TABLE IF EXISTS feedback_installs;
