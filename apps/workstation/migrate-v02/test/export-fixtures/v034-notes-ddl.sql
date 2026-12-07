-- The run notes table: deploy/sql/v0.3.4/upgrade.sql's statements, verbatim (a shipped deploy/sql directory never changes).
-- A copy, not a read: the migrate-test verify item takes no input outside apps/, packages/.
CREATE TABLE IF NOT EXISTS wi_notes (
  id                TEXT PRIMARY KEY,
  work_item_id      TEXT NOT NULL REFERENCES work_items(id),
  kind              TEXT NOT NULL CHECK (kind IN ('decision','question','notice','out_of_scope','risk')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  evidence          TEXT NOT NULL DEFAULT '',
  step              TEXT NOT NULL DEFAULT '',
  round             INTEGER NOT NULL DEFAULT 0,
  spawn             INTEGER NOT NULL DEFAULT 0,
  machine_id        TEXT NOT NULL,
  dedup             TEXT NOT NULL,
  noted_at          TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','handled','pending','follow_up','dropped','agreed','disagreed','deferred')),
  mark_reason       TEXT,
  marked_at         TEXT,
  resolution_reason TEXT,
  resolved_by       TEXT REFERENCES users(id),
  resolved_at       TEXT,
  resolved_basis    TEXT CHECK (resolved_basis IN ('reporter','maintainer','admin')),
  followup_wi_id    TEXT REFERENCES work_items(id),
  defer_milestone   TEXT,
  defer_wi_id       TEXT REFERENCES work_items(id),
  UNIQUE (work_item_id, dedup)
);
CREATE INDEX IF NOT EXISTS idx_wi_notes_state ON wi_notes(state, work_item_id);
