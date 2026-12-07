-- deploy/sql/v0.3.5/rollback.sql — the automatic-rollback counterpart of
-- upgrade.sql (schedules in the registry, the idempotent create).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped. The older binary
-- knows no schedule: every schedule of the registry goes (its installs,
-- its versions, its name), so that binary never lists one as a lane; and
-- the idempotency keys go (a create replayed afterwards files a new work
-- item). Every work item and every lane is untouched. Delete this file
-- with the release window's other rollback files. The CREATE keeps the
-- script runnable on a store the upgrade never reached.
CREATE TABLE IF NOT EXISTS workflow_kinds (name TEXT PRIMARY KEY, kind TEXT NOT NULL);
DELETE FROM workflow_installs WHERE name IN (SELECT name FROM workflow_kinds WHERE kind = 'schedule');
DELETE FROM workflow_versions WHERE name IN (SELECT name FROM workflow_kinds WHERE kind = 'schedule');
DELETE FROM workflows WHERE name IN (SELECT name FROM workflow_kinds WHERE kind = 'schedule');
DROP TABLE IF EXISTS workflow_kinds;
DROP TABLE IF EXISTS wi_idempotency;
