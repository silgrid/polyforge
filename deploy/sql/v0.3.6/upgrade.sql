-- deploy/sql/v0.3.6/upgrade.sql — the follow-up ledger and the run summaries.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: three new tables and four indexes;
-- no existing row is read or rewritten, and nothing here depends on
-- another version of the same release.
--
-- followups: one row per item and project (the fingerprint is the item's
-- identity), its state, the work item that claimed it and a dismissal's
-- reason. followup_sources: every work item that reported the item.
-- run_summaries: one row per session end that left a capsule (work item,
-- session, outcome), its lane and time columns kept apart for queries.
CREATE TABLE IF NOT EXISTS followups (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  fp          TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  area        TEXT NOT NULL DEFAULT '',
  severity    TEXT NOT NULL DEFAULT 'unrated',
  state       TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN ('unclaimed','claimed','dismissed')),
  claim_wi_id TEXT REFERENCES work_items(id),
  reason      TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  resolved_by TEXT REFERENCES users(id),
  resolved_at TEXT,
  UNIQUE (project_id, fp)
);
CREATE INDEX IF NOT EXISTS idx_followups_state ON followups(project_id, state, area);
CREATE TABLE IF NOT EXISTS followup_sources (
  followup_id  TEXT NOT NULL REFERENCES followups(id),
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  note_id      TEXT NOT NULL DEFAULT '',
  step         TEXT NOT NULL DEFAULT '',
  machine_id   TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (followup_id, work_item_id)
);
CREATE INDEX IF NOT EXISTS idx_followup_sources_wi ON followup_sources(work_item_id);
CREATE TABLE IF NOT EXISTS run_summaries (
  id                  TEXT PRIMARY KEY,
  work_item_id        TEXT NOT NULL REFERENCES work_items(id),
  project_id          TEXT NOT NULL REFERENCES projects(id),
  capsule_id          TEXT NOT NULL,
  session_fingerprint TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('done','parked','failed')),
  lane_name           TEXT NOT NULL,
  lane_source         TEXT NOT NULL,
  lane_version        INTEGER,
  lane_hash           TEXT NOT NULL DEFAULT '',
  session_ended_at    TEXT NOT NULL,
  written_at          TEXT NOT NULL,
  machine_id          TEXT NOT NULL,
  summary             TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (work_item_id, session_fingerprint, outcome)
);
CREATE INDEX IF NOT EXISTS idx_run_summaries_lane ON run_summaries(lane_name, session_ended_at);
CREATE INDEX IF NOT EXISTS idx_run_summaries_wi ON run_summaries(work_item_id, capsule_id);
