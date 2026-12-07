-- deploy/sql/v0.3.3/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (alert records and settings, polyforge#296).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The older binary has
-- no alerts: both tables go, and with them the records and settings
-- written inside the failed window (alert history only — the conditions
-- are judged again by the hosts). Every other row is untouched. Delete
-- this file with the release window's other rollback files.
DROP INDEX IF EXISTS idx_alerts_open_key;
DROP TABLE IF EXISTS alerts;
DROP TABLE IF EXISTS alert_settings;
