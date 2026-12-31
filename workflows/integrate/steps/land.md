# Land：确定全量门禁的提交

先读 `handoff.md`、仓规和 `artifacts/integrate/batch.json`。没有本轮修补就原样沿用收集的固定提交，即使目标已有新落地也不追头。

本步只核实，落地操作仅由启动智能体的工具完成。已有本轮修补时，对照启动智能体附言中的逐仓工具结果、实际 PR、`artifacts/integrate/repair-plan.json` 和独立评审的 `reviewed-heads.json`，核准同一清单、目标、分支、起点和 head。逐仓验证实际合入提交在目标历史中且包含已审修补，门禁取该合入提交，而非 PR 头或最新分支头。未修或未落地仓沿用本批原固定提交。人工合并、拒修、目标移动或部分落地均列明原因，交门禁处理；记录不符先停。

按仓用 `pf step run --repo <仓> --label land -- git show --no-patch <提交>` 核对真实结果。确保后续验证在这些提交的干净树上执行，保留本票分支和未合入的工作。写 `artifacts/integrate/land.json`，列门禁仓、最终提交、修补 PR、实际落地和未落地原因。重启先查已完成的操作，不重复落地。

用 `pf step handoff --status done --body @文件` 交代每仓选择及证据号；不能确定真实提交用 `fail`。不问人、不回滚。
