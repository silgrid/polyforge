-- deploy/sql/v0.3.15/rollback.sql — the reverse of upgrade.sql (the
-- butler's work-item source).
--
-- deploy.sh runs it automatically for the version applied in the same
-- run; it is also the manual rollback before deploying an older AIHub:
-- ONE SQLite transaction with the service stopped and foreign_keys OFF.
-- Lost on the way back: which work items the butler filed — their source
-- becomes ai, so the older binary asks a person to approve them as it
-- does any agent's filing.
CREATE TABLE work_items_v0314 (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','needs_owner','ready','running','paused',
                                 'parked','wrapping','done','canceled','failed')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
  source       TEXT NOT NULL DEFAULT 'human'
               CHECK (source IN ('human','ai') OR source GLOB 'schedule:[a-z]*'),
  repo_inventory TEXT,
  lane_pin     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  closed_at    TEXT,
  session_hash        TEXT,
  session_fingerprint TEXT,
  session_machine     TEXT,
  session_started_at  TEXT,
  clean_pause         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, seq)
);
INSERT INTO work_items_v0314 (id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, source, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause)
SELECT id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name,
  CASE WHEN source = 'butler' THEN 'ai' ELSE source END, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause
  FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_v0314 RENAME TO work_items;
CREATE INDEX idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','parked','wrapping');
CREATE INDEX idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;
CREATE TEMP TABLE work_items_v0314_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO work_items_v0314_fk_check (violations)
SELECT COUNT(*) FROM pragma_foreign_key_check('work_items');
DROP TABLE work_items_v0314_fk_check;
