## v0.3.0, 过期的临时文件由主机每天自动清，要长期留的放进 scratch/keep (polyforge#707)

**有什么变化。**

- 主机启动 10 分钟后清一次，之后每天一次：`scratch/raw/` 满 3 天、`scratch/tasks/` 和 `scratch/sessions/` 满 14 天的删掉，票满 14 天的代码副本也一起清。结果写在主机日志里，以 `[cleaning]` 开头。保留天数没有变。
- 工作空间多了 `scratch/keep/`，放要反复用的脚本和数据，不会自动清。设置 → 主机 → 健康检查的「临时目录」会写它占多大。
- 只是有过期的临时文件时，「临时目录」和 `pf doctor` 不再提醒；放错位置的、过期超过 2 天还没清掉的照旧提醒。
- 主机启动时自动把已登记工作空间的 `AGENTS.md` 里 polyforge 那一段换成新的，别的文字不动。

**升级要做的事。** 升级前，把 `scratch/raw/`、`scratch/tasks/`、`scratch/sessions/` 里还要用的东西挪到 `scratch/keep/`（没有这个目录就先建）。升级后 10 分钟就会清第一次。
