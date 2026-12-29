-- deploy/sql/v0.3.22/rollback.sql — the reverse of upgrade.sql (work items in
-- Jira).
--
-- deploy.sh runs this ONLY for the version applied in the same deploy run,
-- as ONE SQLite transaction, with the window stopped; it is also the manual
-- rollback before an older AIHub is deployed. Work items stay, and so do the
-- issues in Jira; what is lost is who connected, which Jira project a project
-- goes to and which issue belongs to which work item.
DROP TABLE IF EXISTS jira_issues;
DROP TABLE IF EXISTS jira_projects;
DROP TABLE IF EXISTS jira_users;
