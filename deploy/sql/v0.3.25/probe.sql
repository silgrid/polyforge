-- deploy/sql/v0.3.25/probe.sql — 0 when shared_items allows 'automation', nonzero otherwise.
SELECT 1 - (SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table'
               AND name = 'shared_items'
               AND sql LIKE '%''automation''%');
