-- deploy/sql/v0.3.19/rollback.sql — the reverse of upgrade.sql (images in
-- chat messages).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed. The messages keep their text;
-- what is lost is which images they carried. The files under chat-images/
-- stay on disk, unread.
DROP TABLE IF EXISTS message_images;
