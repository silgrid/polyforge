-- deploy/sql/v0.3.26/probe.sql — 0 when projects has deleted_at, 1 otherwise.
SELECT 1 - (SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name = 'deleted_at');
