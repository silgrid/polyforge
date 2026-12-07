-- deploy/sql/v0.3.4/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (run notes).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it may also be run
-- by hand before an older release is deployed. The older binary has no
-- run notes: the table goes, and every note with it — the marks and the
-- people's conclusions included (the follow-up work items a disagreement
-- filed stay). Run it before the rollback of a version that rebuilds
-- work_items: the notes reference work items. Every other row is
-- untouched.
DROP INDEX IF EXISTS idx_wi_notes_state;
DROP TABLE IF EXISTS wi_notes;
