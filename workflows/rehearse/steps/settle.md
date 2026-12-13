# Settle：按演练来源结算

读 `handoff.md`、仓规、`artifacts/rehearse/run.json` 和上次结算进度。核对提交、证据号及管家提供的本分支已知红和偶发史。只在隔离环境运行，不问人。

- 排除仍有效且匹配的演练来源已知红。每个新增失败只在原 head 隔离重跑一次：`pf step run --heavy --label rehearsal-rerun --unit <检查> -- <rerun.command 的 argv> <检查名>`，沿用声明要求的提交和独立输出路径。重跑通过且从未判过偶发才算偶发；不另做并行对照。
- 对真红按上次绿以来的落地二分，逐个实际提交用声明的复跑命令定位同一失败。把每次结果和证据号写入 `artifacts/rehearse/reruns.json`，中断后核实再继续。无起点或起点已红归 pre_existing，无法判定归 env_or_flaky。
- 每个责任落地一张紧急 develop 修复票，关联原票，`claim_for` 指向报告人；无归因和无法判定分开建票。核对已有记录，再用 `pf step hub batch @artifacts/rehearse/settle-ops.json` 提交授权的本项目建票操作。列出交管家登记的已知红（来源 l3、命令 l3、单元为检查名）。全部恢复才 fixed；修复已落地仍红则 not_fixed，另交原责任人。

写 `artifacts/rehearse/decision.json`，列 green / red / error / none、证据号、偶发、责任、票号和待结算项。用 `pf step handoff --status done --body @文件` 交接，失败用 `fail`，不因有红回滚落地。
