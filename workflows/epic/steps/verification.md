# Verify：对合并候选做全量验证

读仓规、`handoff.md`、`artifacts/verify-children.md` 和最新评审。确认子票清单、分支、每个落地和当前各仓 head，工作树干净且没有未完成的合并。目标移动或缺子票立即报告。

执行 `pf step plan --tier full`。核对每个任务仓、环境前提、审计和镜像要求；按输出顺序逐条在指定 cwd 执行 `pf step run --heavy --label plan-full --expect pass -- <原 argv>`（计划标了独占的，用 `--exclusive` 代替 `--heavy`），不改参数或缩范围。每项检查带自己的 `--unit`，改对命令后用同一个 `--unit` 重跑。核对父票各项验收。失败记录首个证据，定位与本次接缝的关系；环境不可用、没跑到检查都不是通过。不得修改受验内容。

写 `artifacts/verify/report.md`：逐仓 head、计划、实际命令、退出码、日志和证据号、失败特征与未决事项。全部通过用 `pf step handoff --status done --body @文件`；验证失败用 `fail`，需裁定用 `ask`，不能自行放行红灯。
