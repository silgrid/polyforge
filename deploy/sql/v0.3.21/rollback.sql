-- deploy/sql/v0.3.21/rollback.sql — the reverse of upgrade.sql (comments on
-- work items and memories).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed. The table stays: an older
-- AIHub does not know it, and the next upgrade finds the comments in it.
DROP INDEX IF EXISTS idx_thread_comments_memory;
DROP INDEX IF EXISTS idx_thread_comments_wi;
