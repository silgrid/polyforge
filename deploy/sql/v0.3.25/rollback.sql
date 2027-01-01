-- deploy/sql/v0.3.25/rollback.sql — delete 'automation' rows and restore v0.3.24 shared_items CHECK.
DELETE FROM shared_items WHERE kind = 'automation';
CREATE TABLE shared_items_v0324 (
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
INSERT INTO shared_items_v0324 (kind, user_id, item, name, note, version, content, hash, shared_at)
  SELECT kind, user_id, item, name, note, version, content, hash, shared_at FROM shared_items;
DROP TABLE shared_items;
ALTER TABLE shared_items_v0324 RENAME TO shared_items;
