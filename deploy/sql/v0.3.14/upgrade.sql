-- deploy/sql/v0.3.14/upgrade.sql — each user's primary machine: the one
-- machine that claims the work items the user executes.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). No machine row records when it registered, so a
-- user who operates machines takes, among those heard from in the last day,
-- the one inserted first; when none was heard from, the one heard from last
-- (a retired machine never becomes the primary of a user still at work).
-- The user names another with `pf machines primary <machine>`.
ALTER TABLE users ADD COLUMN primary_machine_id TEXT;

UPDATE users SET primary_machine_id = COALESCE(
  (SELECT m.id FROM machines m
    WHERE m.operator_id = users.id
      AND m.last_heartbeat_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
    ORDER BY m.rowid LIMIT 1),
  (SELECT m.id FROM machines m
    WHERE m.operator_id = users.id
    ORDER BY m.last_heartbeat_at DESC, m.rowid LIMIT 1));
