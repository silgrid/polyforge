# Review：独立审本批修补

先读 `handoff.md`、仓规、`artifacts/integrate/repair.json`、`repair-plan.json` 和上轮发现。逐仓核实基线、分支、干净 head 和全部差异，只看本批修补，不重审原落地。

核实每个归因项都已覆盖，改动仅在必要的测试和文档，未改变产品、配置、生成物、审计、断言强度或选择范围。逐项在修补提交用 `pf step run --heavy --label repair-review --unit <项> --expect pass -- <原命令>` 独立复验。检查仓规、联动及改动引入的新缺陷；偏好不阻断。

写 `artifacts/review.md`：逐条回应前轮发现；新问题列编号、路径、事实、预期、证据号与允许修正的范围。全部通过用 `pf step handoff --status done --body @文件`，列核验过的 head。失败用 `fail`，区分可修问题和必须交回建票的越界项。不改代码或问人。
