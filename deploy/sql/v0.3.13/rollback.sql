-- deploy/sql/v0.3.13/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (the project's cap on running work items).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The column goes with
-- the caps set inside the failed window (an older binary schedules without
-- one); a retry upgrade gives every project the default again. Delete this
-- file with the release window's other rollback files.
ALTER TABLE projects DROP COLUMN max_running;
