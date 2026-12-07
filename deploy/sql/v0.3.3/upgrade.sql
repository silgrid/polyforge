-- deploy/sql/v0.3.3/upgrade.sql — alert records and settings
-- (polyforge#296).
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: two new tables and one index;
-- no existing row is read or rewritten, and nothing here depends on
-- another version of the same release.
--
-- alerts: one row per opened condition (key = kind:subject), at most one
-- open row per key (idx_alerts_open_key), the machine's operator on a
-- machine_lost row, the opener's detail and the clear. alert_settings:
-- the one team-wide row (id 1) — the group the team messages go to and
-- each kind's minutes (0 = off).
CREATE TABLE IF NOT EXISTS alerts (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  operator_id TEXT,
  detail      TEXT NOT NULL DEFAULT '',
  opened_at   TEXT NOT NULL,
  opened_by   TEXT NOT NULL REFERENCES users(id),
  cleared_at  TEXT,
  cleared_by  TEXT REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_open_key ON alerts(key) WHERE cleared_at IS NULL;
CREATE TABLE IF NOT EXISTS alert_settings (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  group_id             TEXT,
  machine_lost_minutes INTEGER NOT NULL,
  rate_limit_minutes   INTEGER NOT NULL,
  updated_by           TEXT NOT NULL REFERENCES users(id),
  updated_at           TEXT NOT NULL
);
