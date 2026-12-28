-- deploy/sql/v0.3.20/rollback.sql — the reverse of upgrade.sql (AIHub in
-- Slack).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed. Messages, read marks and work
-- items stay; what is lost is who bound which Slack account and what waited
-- to be sent there.
ALTER TABLE conversation_members DROP COLUMN slack_off;
ALTER TABLE conversation_members DROP COLUMN slack_seq;
DROP TABLE IF EXISTS slack_questions;
DROP TABLE IF EXISTS slack_posts;
DROP TABLE IF EXISTS slack_users;
