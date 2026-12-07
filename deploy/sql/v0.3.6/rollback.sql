-- deploy/sql/v0.3.6/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (the follow-up ledger and the run summaries).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The older binary has
-- no ledger and no run summaries: all three tables go, and with them the
-- items and summaries written inside the failed window (the ledger
-- memories written before the upgrade are untouched). Every other row is untouched. It runs before the rollback of
-- any older version of the same release (its rows reference work items).
-- Delete this file with the release window's other rollback files.
DROP INDEX IF EXISTS idx_run_summaries_wi;
DROP INDEX IF EXISTS idx_run_summaries_lane;
DROP TABLE IF EXISTS run_summaries;
DROP INDEX IF EXISTS idx_followup_sources_wi;
DROP TABLE IF EXISTS followup_sources;
DROP INDEX IF EXISTS idx_followups_state;
DROP TABLE IF EXISTS followups;
