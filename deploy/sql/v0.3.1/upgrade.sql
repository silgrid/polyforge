-- deploy/sql/v0.3.1/upgrade.sql — the AIHub workflow registry
-- (polyforge#286 dev.31).
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: three new tables and one
-- nullable column; no existing row is rewritten.
--
-- workflows: one row per published workflow — its name (the lane name
-- rule, unique across the AIHub), the original publisher, the clone's
-- derivation record, its status ('deleted' is a tombstone: the name is
-- never reused, the versions stay) and its scope: project_id names the
-- one project a project workflow belongs to, NULL is a global workflow
-- (a scope only widens, project -> global). workflow_versions: the immutable versions — content
-- hash, workflow contract, the publishing host's release, the manifest
-- (JSON), the archive itself, its file bytes summed and the publisher's
-- opaque policy summary; a row is never updated. workflow_installs: the
-- version of a workflow a project may choose for a new work item.
-- work_items.lane_pin: the work item's pinned lane (JSON
-- {source, name, version, hash}), NULL when none was written.
--
-- The tables use IF NOT EXISTS: a dev.31 binary that ran on the store
-- before this window already created them (empty) through its Core DDL.
CREATE TABLE IF NOT EXISTS workflows (
  name              TEXT PRIMARY KEY,
  publisher_user_id TEXT NOT NULL REFERENCES users(id),
  derived_from      TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
  project_id        TEXT REFERENCES projects(id),
  created_at        TEXT NOT NULL,
  deleted_at        TEXT,
  deleted_by        TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  name           TEXT NOT NULL REFERENCES workflows(name),
  version        INTEGER NOT NULL CHECK (version >= 1),
  content_hash   TEXT NOT NULL,
  contract       INTEGER NOT NULL,
  built_against  TEXT NOT NULL DEFAULT '',
  manifest       TEXT NOT NULL,
  archive        BLOB NOT NULL,
  size           INTEGER NOT NULL,
  policy_summary TEXT,
  published_at   TEXT NOT NULL,
  PRIMARY KEY (name, version),
  UNIQUE (name, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_hash ON workflow_versions(content_hash);
CREATE TABLE IF NOT EXISTS workflow_installs (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  name         TEXT NOT NULL,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name),
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);
ALTER TABLE work_items ADD COLUMN lane_pin TEXT;
