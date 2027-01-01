-- deploy/sql/v0.3.25/rollback.sql — the reverse of upgrade.sql (shared
-- automations removed and shared_items restored to v0.3.24 CHECK).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed.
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
