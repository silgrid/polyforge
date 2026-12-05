-- deploy/sql/v0.3.1/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (the AIHub workflow registry, polyforge#286 dev.31).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The older binary has
-- no registry: the three tables go, and with them whatever the new
-- version published, installed or pinned inside the failed window (drain
-- registry use before a later manual rollback — a person's own
-- stop-the-service operation); work_items.lane_pin goes (DROP COLUMN,
-- SQLite >= 3.35, deploy.sh's preflight gate). Every other row is
-- untouched. Delete this file with the release window's other rollback
-- files.
DROP TABLE IF EXISTS workflow_installs;
DROP TABLE IF EXISTS workflow_versions;
DROP TABLE IF EXISTS workflows;
ALTER TABLE work_items DROP COLUMN lane_pin;
