-- deploy/sql/v0.3.23/rollback.sql — the reverse of upgrade.sql (people's
-- comments in Jira).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed. The comments stay, here and in
-- Jira; what is lost is which were written there: after the next upgrade
-- those written since their writer connected go to Jira once more.
DROP TABLE IF EXISTS jira_comments;
