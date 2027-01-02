-- deploy/sql/v0.3.26/upgrade.sql — add nullable deleted_at column to projects for soft delete.
ALTER TABLE projects ADD COLUMN deleted_at TEXT;
