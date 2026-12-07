-- deploy/sql/v0.3.2/rollback.sql — the reverse of upgrade.sql (the
-- work-item main states, polyforge#346).
--
-- deploy.sh runs it automatically for the version applied in the same
-- run; it is also the manual rollback before deploying an older AIHub
-- (deploy.sh refuses that downgrade while the running tree carries this
-- version): ONE SQLite transaction with the service stopped and foreign_keys
-- OFF. Lost on the way back: the fixes and follows_up dependencies, the
-- source column, and which queued work item was draft, needs_owner or
-- ready (a needs_owner row's waiting_on 'owner' is cleared, as it was
-- before the upgrade set it). wrapping goes back to running (its session
-- is kept), parked_seal moves back to blocked_seal.
CREATE TABLE work_items_v031 (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','running','paused','blocked',
                                 'wrapped','failed','canceled')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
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
INSERT INTO work_items_v031 (id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause)
SELECT id, seq, project_id, goal, content, parent_id,
       CASE
         WHEN status IN ('draft','needs_owner','ready') THEN 'queued'
         WHEN status = 'parked' THEN 'blocked'
         WHEN status = 'wrapping' THEN 'running'
         WHEN status = 'done' THEN 'wrapped'
         ELSE status
       END,
       priority, milestone, labels,
       CASE WHEN json_type(attrs, '$.parked_seal') IS NOT NULL
            THEN json_set(json_remove(attrs, '$.parked_seal'), '$.blocked_seal', json(json_extract(attrs, '$.parked_seal')))
            ELSE attrs END,
       reporter, assignee,
       CASE WHEN status = 'needs_owner' AND waiting_on = 'owner' THEN NULL ELSE waiting_on END,
       bundle_name, repo_inventory, lane_pin, created_at, updated_at, closed_at,
       session_hash, session_fingerprint, session_machine, session_started_at, clean_pause
  FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_v031 RENAME TO work_items;
CREATE INDEX idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','blocked');
CREATE INDEX idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;
CREATE TABLE wi_dependencies_v031 (
  blocking_wi_id TEXT NOT NULL REFERENCES work_items(id),
  blocked_wi_id  TEXT NOT NULL REFERENCES work_items(id),
  kind           TEXT NOT NULL CHECK (kind IN ('blocks','supersedes','related')),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (blocking_wi_id, blocked_wi_id, kind),
  CHECK (blocking_wi_id <> blocked_wi_id)
);
INSERT INTO wi_dependencies_v031 (blocking_wi_id, blocked_wi_id, kind, created_at)
SELECT blocking_wi_id, blocked_wi_id, kind, created_at FROM wi_dependencies
 WHERE kind IN ('blocks','supersedes','related');
DROP TABLE wi_dependencies;
ALTER TABLE wi_dependencies_v031 RENAME TO wi_dependencies;
CREATE INDEX idx_dep_blocked ON wi_dependencies(blocked_wi_id, kind);
CREATE TEMP TABLE v032_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO v032_fk_check (violations)
SELECT (SELECT COUNT(*) FROM pragma_foreign_key_check('work_items'))
     + (SELECT COUNT(*) FROM pragma_foreign_key_check('wi_dependencies'));
DROP TABLE v032_fk_check;
