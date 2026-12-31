-- deploy/sql/v0.3.24/rollback.sql — the reverse of upgrade.sql (shared
-- agents, skills and workflows).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed.
DROP TABLE IF EXISTS shared_items;
DROP TABLE IF EXISTS agent_starts;
