-- deploy/sql/v0.3.11/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (AIHub-wide lane installs, the market's switch).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. Both tables go with
-- the installs and the switch written inside the failed window; nothing is
-- restored. The older binary reads its per-project installs, untouched by
-- the upgrade. Delete this file with the release window's other rollback
-- files.
DROP TABLE IF EXISTS workflow_market;
DROP TABLE IF EXISTS lane_installs;
