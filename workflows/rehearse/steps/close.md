# Close：登记演练结论

读 `handoff.md` 和 `artifacts/rehearse/` 的执行、复跑、判定及建票记录。核实每个仓的结果、证据号、责任和已知红处置。缺证据不推断成功；没有声明、检查红和环境无法判断分开说。

在 `artifacts/wrap/wrap.json` 顶层写入本次实际的 `rehearsal` 对象：`result`（green / red / error / none）、`branch`、触发原因、按仓名索引的 `repos`、偶发、责任、修复票、已知红和关闭时间 `closed_at`。
逐仓写提交 `commit`、组装提交、版本、起点、覆盖提交数组 `covers`、环境指纹、检查及其结果和仓库结论 `result`。覆盖范围从受验头沿第一父链回溯到最近触及发布路径的提交，不把未覆盖变更算进去。

close 是最后一个会话，本步还须写 `artifacts/wrap.md`，结论在前，列每仓证据号和后续票。用 `pf step handoff --status done --body @文件` 交代两个文件路径。管家核对后直接调用 `pf run wrap <票>` 一次，将演练记录与收尾报告一并写入 Hub。未能完成记录用 `fail`，指出缺项；不问人、不修复、不执行真正的发布。
