-- deploy/sql/v0.3.16/upgrade.sql — run notes without a person's conclusion.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Nobody concludes a run note any more: the wrap's
-- pending mark and a person's agreed / disagreed / deferred go, and with
-- them the seven conclusion columns. Every note that carried one is copied
-- to wi_notes_v0316_bak first (its id, its state and the seven columns), so
-- rollback.sql restores it; the note itself becomes handled. SQLite cannot
-- change a CHECK in place, so wi_notes is rebuilt (create, copy, drop,
-- rename, with the runner's connection having foreign_keys OFF, as for
-- v0.3.2) and its index created again. The last statements fail the
-- transaction when the rebuilt table breaks a foreign key.
CREATE TABLE wi_notes_v0316_bak (
  id                TEXT PRIMARY KEY,
  state             TEXT NOT NULL,
  resolution_reason TEXT,
  resolved_by       TEXT,
  resolved_at       TEXT,
  resolved_basis    TEXT,
  followup_wi_id    TEXT,
  defer_milestone   TEXT,
  defer_wi_id       TEXT
);
INSERT INTO wi_notes_v0316_bak (id, state, resolution_reason, resolved_by, resolved_at, resolved_basis,
  followup_wi_id, defer_milestone, defer_wi_id)
SELECT id, state, resolution_reason, resolved_by, resolved_at, resolved_basis,
       followup_wi_id, defer_milestone, defer_wi_id
  FROM wi_notes
 WHERE state IN ('pending','agreed','disagreed','deferred')
    OR resolution_reason IS NOT NULL OR resolved_by IS NOT NULL OR resolved_at IS NOT NULL
    OR resolved_basis IS NOT NULL OR followup_wi_id IS NOT NULL
    OR defer_milestone IS NOT NULL OR defer_wi_id IS NOT NULL;
CREATE TABLE wi_notes_v0316 (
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
  state             TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','handled','follow_up','dropped')),
  mark_reason       TEXT,
  marked_at         TEXT,
  UNIQUE (work_item_id, dedup)
);
INSERT INTO wi_notes_v0316 (id, work_item_id, kind, title, body, evidence, step, round, spawn,
  machine_id, dedup, noted_at, created_at, state, mark_reason, marked_at)
SELECT id, work_item_id, kind, title, body, evidence, step, round, spawn,
       machine_id, dedup, noted_at, created_at,
       CASE WHEN state IN ('pending','agreed','disagreed','deferred') THEN 'handled' ELSE state END,
       mark_reason, marked_at
  FROM wi_notes;
DROP INDEX IF EXISTS idx_wi_notes_state;
DROP TABLE wi_notes;
ALTER TABLE wi_notes_v0316 RENAME TO wi_notes;
CREATE INDEX idx_wi_notes_state ON wi_notes(state, work_item_id);
CREATE TEMP TABLE v0316_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO v0316_fk_check (violations)
SELECT COUNT(*) FROM pragma_foreign_key_check('wi_notes');
DROP TABLE v0316_fk_check;
