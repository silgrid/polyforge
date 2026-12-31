-- deploy/sql/v0.3.24/upgrade.sql — shared agents, skills and workflows.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row is rewritten.
CREATE TABLE IF NOT EXISTS shared_items (
  kind      TEXT NOT NULL CHECK (kind IN ('agent','skill','workflow')),
  user_id   TEXT NOT NULL REFERENCES users(id),
  item      TEXT NOT NULL,
  name      TEXT NOT NULL,
  note      TEXT NOT NULL,
  version   TEXT NOT NULL,
  content   TEXT NOT NULL,
  hash      TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY (kind, user_id, item)
);
