-- deploy/sql/v0.3.25/upgrade.sql — rebuild shared_items so CHECK(kind) allows 'automation'.
CREATE TABLE shared_items_v0325 (
  kind      TEXT NOT NULL CHECK (kind IN ('agent','skill','workflow','automation')),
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
INSERT INTO shared_items_v0325 (kind, user_id, item, name, note, version, content, hash, shared_at)
  SELECT kind, user_id, item, name, note, version, content, hash, shared_at FROM shared_items;
DROP TABLE shared_items;
ALTER TABLE shared_items_v0325 RENAME TO shared_items;
