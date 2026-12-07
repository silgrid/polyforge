-- deploy/sql/v0.3.11/upgrade.sql — lanes installed AIHub-wide and the
-- workflow market's switch.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: two new tables; no existing row
-- is read or rewritten, and nothing here depends on another version of
-- the same release.
--
-- lane_installs: the one version of each lane every project of this
-- AIHub may choose for a new work item. The per-project lane installs and
-- workflows.project_id a store carries from before stay as they are and
-- are no longer read: lanes are not migrated, a lane is installed again.
-- workflow_market: at most one row; open=1 lets anyone read the active
-- lanes through the anonymous market routes, no row is closed.
CREATE TABLE IF NOT EXISTS lane_installs (
  name         TEXT PRIMARY KEY,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);
CREATE TABLE IF NOT EXISTS workflow_market (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  open       INTEGER NOT NULL CHECK (open IN (0, 1)),
  changed_by TEXT NOT NULL REFERENCES users(id),
  changed_at TEXT NOT NULL
);
