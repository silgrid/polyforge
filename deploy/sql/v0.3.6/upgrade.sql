-- deploy/sql/v0.3.6/upgrade.sql — the follow-up ledger.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: two new tables and two indexes;
-- no existing row is read or rewritten, and nothing here depends on
-- another version of the same release.
--
-- followups: one row per item and project (the fingerprint is the item's
-- identity), its state, the work item that claimed it and a dismissal's
-- reason. followup_sources: every work item that reported the item.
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
