-- deploy/sql/v0.3.2/upgrade.sql — the work-item main states
-- (polyforge#346 STATE-MODEL).
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). SQLite cannot change a CHECK in place, so
-- work_items and wi_dependencies are rebuilt (create, copy, drop, rename, with
-- the runner's connection having foreign_keys OFF, as for v0.3.0) and every
-- index on them is created again. The rows keep their bytes except:
--   status  queued with an unconfirmed auto-analysis marker in its
--           analysis section -> needs_owner (waiting_on owner when it
--           had none); other queued -> ready when a lane is bound, else
--           draft; blocked -> parked; wrapped -> done.
--   source  new column, 'human' on every existing row.
--   attrs   the blocked_seal key moves to parked_seal.
--   kind    wi_dependencies admits fixes and follows_up.
-- updated_at and wi_events are not touched. The marker test is the same
-- as AnalysisUnconfirmed (internal/common/workflow/analysis.go): the
-- first `## Analysis` / `## 分析` section, up to the next level-one or
-- level-two heading, holds a line that trims to
-- `<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->`;
-- upgrade_v032_test.go holds the two equal. The last two statements fail
-- the transaction when a rebuilt table breaks a foreign key.
CREATE TEMP TABLE v032_section (id TEXT NOT NULL, line TEXT NOT NULL);
INSERT INTO v032_section (id, line)
WITH RECURSIVE walk(id, rest, line, st, body) AS (
  SELECT id, content || char(10), '', 0, 0 FROM work_items
   WHERE status = 'queued' AND content IS NOT NULL
  UNION ALL
  SELECT id,
         substr(rest, instr(rest, char(10)) + 1),
         trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)),
         CASE WHEN st = 0 THEN (CASE WHEN (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '##' AND length(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3)) > length(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32))) AND ((substr(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's')), 1, 8) = 'analysis' AND (length(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's'))) = 8 OR substr(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's')), 9, 1) NOT GLOB '[A-Za-z0-9_]')) OR substr(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 1, 2) = '分析')) THEN 1 ELSE 0 END)
              WHEN (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '# ' OR substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 3) = '## ') THEN 2 ELSE 1 END,
         CASE WHEN st = 1 AND NOT (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '# ' OR substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 3) = '## ') THEN 1 ELSE 0 END
    FROM walk WHERE rest <> '' AND st < 2
)
SELECT id, replace(replace(replace(replace(line, char(9), ' '), char(10), ' '), char(12), ' '), char(13), ' ')
  FROM walk WHERE body = 1;
CREATE TEMP TABLE v032_unconfirmed (id TEXT PRIMARY KEY);
INSERT OR IGNORE INTO v032_unconfirmed (id)
SELECT id FROM (
  SELECT id, ltrim(substr(b1, instr(b1, ' ')), ' ') AS c, instr(b1, ' ') AS sp FROM (
    SELECT id, ltrim(substr(a1, 17), ' ') AS b1, a1 FROM (
      SELECT id, ltrim(substr(line, 5), ' ') AS a1 FROM v032_section WHERE line GLOB '<!' || char(45, 45) || '*'
    ) WHERE a1 GLOB 'pf:auto-analysis *'
  )
) WHERE sp > 1 AND c GLOB 'unconfirmed*' AND ltrim(substr(c, 12), ' ') GLOB char(45, 45, 62) || '*';
CREATE TABLE work_items_v032 (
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
INSERT INTO work_items_v032 (id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, source, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause)
SELECT id, seq, project_id, goal, content, parent_id,
       CASE
         WHEN status = 'queued' AND id IN (SELECT id FROM v032_unconfirmed) THEN 'needs_owner'
         WHEN status = 'queued' AND bundle_name IS NOT NULL AND bundle_name <> '' THEN 'ready'
         WHEN status = 'queued' THEN 'draft'
         WHEN status = 'blocked' THEN 'parked'
         WHEN status = 'wrapped' THEN 'done'
         ELSE status
       END,
       priority, milestone, labels,
       CASE WHEN json_type(attrs, '$.blocked_seal') IS NOT NULL
            THEN json_set(json_remove(attrs, '$.blocked_seal'), '$.parked_seal', json(json_extract(attrs, '$.blocked_seal')))
            ELSE attrs END,
       reporter, assignee,
       CASE WHEN status = 'queued' AND id IN (SELECT id FROM v032_unconfirmed) AND waiting_on IS NULL
            THEN 'owner' ELSE waiting_on END,
       bundle_name, 'human', repo_inventory, lane_pin, created_at, updated_at, closed_at,
       session_hash, session_fingerprint, session_machine, session_started_at, clean_pause
  FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_v032 RENAME TO work_items;
CREATE INDEX idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','parked','wrapping');
CREATE INDEX idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;
CREATE TABLE wi_dependencies_v032 (
  blocking_wi_id TEXT NOT NULL REFERENCES work_items(id),
  blocked_wi_id  TEXT NOT NULL REFERENCES work_items(id),
  kind           TEXT NOT NULL CHECK (kind IN ('blocks','supersedes','related','fixes','follows_up')),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (blocking_wi_id, blocked_wi_id, kind),
  CHECK (blocking_wi_id <> blocked_wi_id)
);
INSERT INTO wi_dependencies_v032 (blocking_wi_id, blocked_wi_id, kind, created_at)
SELECT blocking_wi_id, blocked_wi_id, kind, created_at FROM wi_dependencies;
DROP TABLE wi_dependencies;
ALTER TABLE wi_dependencies_v032 RENAME TO wi_dependencies;
CREATE INDEX idx_dep_blocked ON wi_dependencies(blocked_wi_id, kind);
DROP TABLE v032_section;
DROP TABLE v032_unconfirmed;
CREATE TEMP TABLE v032_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO v032_fk_check (violations)
SELECT (SELECT COUNT(*) FROM pragma_foreign_key_check('work_items'))
     + (SELECT COUNT(*) FROM pragma_foreign_key_check('wi_dependencies'));
DROP TABLE v032_fk_check;
