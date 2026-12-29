-- deploy/sql/v0.3.22/upgrade.sql — work items in Jira.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row is rewritten.
--
-- The tables may exist already, written by a binary that opened the store
-- first. A project's and a work item's rows go with them, so deleting a
-- project needs no step of its own. No table holds a Jira token.
CREATE TABLE IF NOT EXISTS jira_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  name    TEXT NOT NULL,
  since   TEXT NOT NULL,
  broken  INTEGER NOT NULL DEFAULT 0 CHECK (broken IN (0,1))
);
CREATE TABLE IF NOT EXISTS jira_projects (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cloud_id   TEXT NOT NULL,
  site_url   TEXT NOT NULL,
  jira_id    TEXT NOT NULL,
  jira_key   TEXT NOT NULL,
  jira_name  TEXT NOT NULL,
  type_id    TEXT NOT NULL,
  type_name  TEXT NOT NULL,
  done_id    TEXT NOT NULL DEFAULT '',
  done_name  TEXT NOT NULL DEFAULT '',
  since      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jira_issues (
  work_item_id TEXT PRIMARY KEY REFERENCES work_items(id) ON DELETE CASCADE,
  jira_id      TEXT NOT NULL,
  issue_id     TEXT NOT NULL DEFAULT '',
  issue_key    TEXT NOT NULL DEFAULT '',
  url          TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  category     TEXT NOT NULL DEFAULT '',
  seen         TEXT NOT NULL DEFAULT '',
  retry_at     TEXT NOT NULL DEFAULT '',
  error        TEXT NOT NULL DEFAULT ''
);
