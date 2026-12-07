-- deploy/sql/v0.3.2/probe.sql — structural applied-check of upgrade.sql
-- (the work-item main states, polyforge#346).
--
-- The FINAL statement answers one value: 0 when work_items carries the
-- new status CHECK and the source column and wi_dependencies admits
-- follows_up (skip this version), nonzero to apply upgrade.sql. Purely
-- structural; no bookkeeping table is written. A store whose work_items
-- table is missing answers nonzero too.
SELECT (CASE WHEN (SELECT instr(sql, '''parked''') FROM sqlite_master
                    WHERE type = 'table' AND name = 'work_items') > 0 THEN 0 ELSE 1 END)
     + (1 - (SELECT COUNT(*) FROM pragma_table_info('work_items') WHERE name = 'source'))
     + (CASE WHEN (SELECT instr(sql, '''follows_up''') FROM sqlite_master
                    WHERE type = 'table' AND name = 'wi_dependencies') > 0 THEN 0 ELSE 1 END);
