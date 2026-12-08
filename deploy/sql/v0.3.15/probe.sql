-- deploy/sql/v0.3.15/probe.sql — structural applied-check of upgrade.sql
-- (the butler's work-item source).
--
-- The FINAL statement answers one value: 0 when work_items' source CHECK
-- admits butler (skip this version), nonzero to apply upgrade.sql. A
-- binary carrying this version that created the store wrote that CHECK
-- through its Core DDL, so the probe answers 0 there. A store whose
-- work_items table is missing answers nonzero too.
SELECT CASE WHEN (SELECT instr(sql, '''butler''') FROM sqlite_master
                   WHERE type = 'table' AND name = 'work_items') > 0 THEN 0 ELSE 1 END;
