# Land：确定全量门禁的提交

先读 `handoff.md`、仓规和 `artifacts/integrate/batch.json`。没有本轮修补就原样沿用收集的固定提交，即使目标已有新落地也不追头。

有本轮修补时，核实 `artifacts/integrate/repair-plan.json` 和独立评审指向同一清单、分支、起点及 head。将核准的仓、目标和提交交管家走受锁保护的落地操作。只允许本轮已审的修补经 PR 落地；人合并模式、目标已移、拒修、锁不可用或内容不符都不自行操作。不把未合入的修补当作门禁对象。

按仓用 `pf step run --repo <仓> --label land -- git show --no-patch <提交>` 核对真实结果。写 `artifacts/integrate/land.json`，列门禁仓、最终提交、修补 PR、实际落地和未落地原因。重启先查已完成的操作，不重复落地。

用 `pf step handoff --status done --body @文件` 交代每仓选择及证据号；不能确定真实提交用 `fail`。不问人、不回滚。
