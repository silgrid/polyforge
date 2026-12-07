-- deploy/sql/v0.3.5/upgrade.sql — schedules in the workflow registry and
-- the idempotent work-item create.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: two new tables; no existing row
-- is read or rewritten, and nothing here depends on another version of
-- the same release.
--
-- workflow_kinds: one row per registry workflow that is not a lane (a
-- workflow without one is a lane); no foreign key, so the rollback can
-- delete the workflows its rows name before it drops the table. wi_idempotency: one row per
-- (project, key) a work-item create carried, naming the work item it
-- created.
CREATE TABLE IF NOT EXISTS workflow_kinds (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('schedule'))
);
CREATE TABLE IF NOT EXISTS wi_idempotency (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  key          TEXT NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, key)
);
