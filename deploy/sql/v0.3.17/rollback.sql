-- deploy/sql/v0.3.17/rollback.sql — the reverse of upgrade.sql (the project
-- settings object and its revision).
--
-- deploy.sh runs this ONLY for the version applied in the same run, as ONE
-- SQLite transaction, with the window stopped. The settings written inside
-- the failed window go with the columns; a retry upgrade starts them at the
-- defaults again.
ALTER TABLE projects DROP COLUMN settings_rev;
ALTER TABLE projects DROP COLUMN settings;
