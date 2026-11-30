-- deploy/sql/v0.2.5/probe.sql — structural applied-check of upgrade.sql
-- (group conversations, polyforge#288).
-- 0 = already applied (conversations carries both name and created_by),
-- nonzero = apply.
SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('conversations')
                  WHERE name IN ('name','created_by')) = 2 THEN 0 ELSE 1 END;
