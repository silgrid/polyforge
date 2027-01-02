-- deploy/sql/v0.3.26/rollback.sql — drop deleted_at column from projects.
ALTER TABLE projects DROP COLUMN deleted_at;
