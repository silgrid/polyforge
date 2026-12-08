-- deploy/sql/v0.3.16/rollback.sql — the reverse of upgrade.sql (run notes
-- without a person's conclusion).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped and foreign_keys OFF;
-- it is also the manual rollback before an older AIHub is deployed. wi_notes
-- is rebuilt in its v0.3.4 shape; a note backed up by upgrade.sql gets its
-- state and its seven conclusion columns back from wi_notes_v0316_bak,
-- every other note keeps its row; the backup table goes. Run it before the
-- rollback of a version that rebuilds work_items: the notes reference work
-- items.
CREATE TABLE wi_notes_v034 (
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
INSERT INTO wi_notes_v034 (id, work_item_id, kind, title, body, evidence, step, round, spawn,
  machine_id, dedup, noted_at, created_at, state, mark_reason, marked_at, resolution_reason,
  resolved_by, resolved_at, resolved_basis, followup_wi_id, defer_milestone, defer_wi_id)
SELECT n.id, n.work_item_id, n.kind, n.title, n.body, n.evidence, n.step, n.round, n.spawn,
       n.machine_id, n.dedup, n.noted_at, n.created_at, COALESCE(b.state, n.state), n.mark_reason, n.marked_at,
       b.resolution_reason, b.resolved_by, b.resolved_at, b.resolved_basis, b.followup_wi_id, b.defer_milestone, b.defer_wi_id
  FROM wi_notes n LEFT JOIN wi_notes_v0316_bak b ON b.id = n.id;
DROP INDEX IF EXISTS idx_wi_notes_state;
DROP TABLE wi_notes;
ALTER TABLE wi_notes_v034 RENAME TO wi_notes;
CREATE INDEX idx_wi_notes_state ON wi_notes(state, work_item_id);
DROP TABLE IF EXISTS wi_notes_v0316_bak;
