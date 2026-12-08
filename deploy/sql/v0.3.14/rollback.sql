-- deploy/sql/v0.3.14/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (each user's primary machine).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The column goes with
-- every primary named inside the failed window (an older binary lets any
-- host claim); a retry upgrade fills it again. Delete this file with the
-- release window's other rollback files.
ALTER TABLE users DROP COLUMN primary_machine_id;
