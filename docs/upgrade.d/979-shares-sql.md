## v0.3.0, AIHub 公开表支持自动化任务 (polyforge#979)

**升级要做的事。** 先升级 AIHub，后升级主机。

AIHub 的数据库升到 `v0.3.25`：重建 `shared_items` 表，让 `kind` 允许 `'automation'`，原有公开记录不变。

```sql
CREATE TABLE shared_items_v0325 (
  kind      TEXT NOT NULL CHECK (kind IN ('agent','skill','workflow','automation')),
  user_id   TEXT NOT NULL REFERENCES users(id),
  item      TEXT NOT NULL,
  name      TEXT NOT NULL,
  note      TEXT NOT NULL,
  version   TEXT NOT NULL,
  content   TEXT NOT NULL,
  hash      TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY (kind, user_id, item)
);
INSERT INTO shared_items_v0325 (kind, user_id, item, name, note, version, content, hash, shared_at)
  SELECT kind, user_id, item, name, note, version, content, hash, shared_at FROM shared_items;
DROP TABLE shared_items;
ALTER TABLE shared_items_v0325 RENAME TO shared_items;
```

**要留意。**

- 主机升了、AIHub 没升：查看或公开自动化任务时，页面提示「这个 AIHub 还不支持自动化，先升级它」，其余正常。
- AIHub 升了、主机没升：旧主机按类型请求公开列表，不受影响。

**退回旧版。**

- 共用 AIHub 退回旧版：在停服窗口运行 `deploy/sql/v0.3.25/rollback.sql`，先删掉 `kind = 'automation'` 的行，再换回只允许 `agent`、`skill`、`workflow` 的旧表；原有智能体、技能和工作流的公开记录不变。
- 主机自带 AIHub 退回旧版：旧版 `pf` 读到已记录 `v0.3.25` 的存储会以 `aihub-schema-newer` 拒绝启动，需按升级前拍下的快照恢复。
