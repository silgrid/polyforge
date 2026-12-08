-- deploy/sql/v0.3.12/upgrade.sql — the feedback intake's installs and
-- reports.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: two new tables and two indexes;
-- no existing row is read or rewritten, and nothing here depends on
-- another version of the same release.
--
-- feedback_installs: one row per install key the intake has accepted a
-- report from (the id is derived from the key). feedback_reports: one row
-- per accepted report — the work item it filed or the comment it became,
-- its signature and an optional screenshot. The work items and comments
-- themselves are ordinary rows.
CREATE TABLE IF NOT EXISTS feedback_installs (
  install_id   TEXT PRIMARY KEY,
  public_key   TEXT NOT NULL,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  last_ip_hash TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS feedback_reports (
  id              TEXT PRIMARY KEY,
  install_id      TEXT NOT NULL REFERENCES feedback_installs(install_id),
  client_id       TEXT NOT NULL,
  work_item_id    TEXT NOT NULL REFERENCES work_items(id),
  comment_id      TEXT,
  sig             TEXT NOT NULL DEFAULT '',
  screenshot_type TEXT,
  screenshot      BLOB,
  created_at      TEXT NOT NULL,
  UNIQUE (install_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_feedback_reports_sig ON feedback_reports(sig, work_item_id);
CREATE INDEX IF NOT EXISTS idx_feedback_reports_install ON feedback_reports(install_id, created_at);
