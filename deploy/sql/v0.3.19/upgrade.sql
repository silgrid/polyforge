-- deploy/sql/v0.3.19/upgrade.sql — images in chat messages.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). Purely additive: no existing row or table changes.
--
-- message_images names the images of a person's message; the bytes are the
-- files chat-images/<id> of the data directory. A row goes with its message
-- (ON DELETE CASCADE).
CREATE TABLE IF NOT EXISTS message_images (
  id         TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  deleted_at TEXT,
  UNIQUE (message_id, position)
);
