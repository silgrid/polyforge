# Verify：验证同步后的提交

读 `handoff.md`、仓规、同步结果、`artifacts/build/units.json` 和 `artifacts/build/change-analysis.json`，确认没有未完成的合并、未提交改动或移动的 head。若同一组提交和这两份输入上轮已红，先交启动智能体按车道处理，不盲目重跑。

1. 执行 `pf step plan --tier light`，逐仓核对范围、诊断、补充测试、未覆盖路径与前置条件；计划升级到全量也照做，不删减。测试、构建、镜像与容器命令使用 `--heavy`；计划标了独占的，用 `--exclusive`。
2. 按顺序切到每条的 cwd，用 `pf step run --label plan-light --expect pass -- <原 argv>`。保留参数边界，不替换 shell、不拼接命令；`--repo` 只适用于仓根。每项检查带自己的 `--unit`，改对命令后用同一个 `--unit` 重跑。核对所有改动仓和每个单元，计划外必须补跑的另列。按实际 exit 和日志判断，不用交接代替执行。
3. 失败保留首轮证据。按车道条件在同一 head 用原命令单独重跑一次；若疑似早就红，在隔离的目标基线用同命令验证同一失败特征，不改任务树。分别记证据号、提交和具体失败；相同检查曾偶发则不能再按偶发放行。环境无法运行、日志缺失、范围不全都不能当绿。
4. 写 `artifacts/verify/report.md`：逐仓基线、实际 head 和干净状态，逐项计划、退出码、证据号、失败及复跑、红灯归因和剩余风险。计划里 `deferred` 的检查不进 `commands`，逐条写进报告「本机不具备 <能力>，留给发布门禁」，不当作失败，也不写成通过。不得修改受验内容、跳过检查或自行放行。

用 `pf step handoff --status done --body @文件` 给出报告路径、结论和证据号。失败用 `fail`，归因不清或需要 owner 决定用 `ask`。
