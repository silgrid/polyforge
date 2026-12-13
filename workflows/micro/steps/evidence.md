# Evidence：在同步后的提交重新取证

读仓规、`handoff.md` 和 `artifacts/fix/evidence.json`。核准每个仓的同步目标与干净 head。对照新基线重查完整 diff，仍须全部是 `micro_path` 允许的文档文字，不含规则文件。用 `pf step plan --tier fast --repo <仓>` 和基线声明的 `micro_check` 重建顺序，与已审计划逐条核对；有出入就退回，不擅改。

从各命令声明的 cwd 逐条 `pf step run --label micro --expect pass -- <原 argv>`，重活加 `--heavy`。每仓先快检后文档检查，不借用 fix 的结果。首个非零即停。没有执行、条件不具备或树变动都不是绿。

记录各仓目标、head、范围、命令和退出码、证据号。全部通过用 `pf step handoff --status done --body @文件`；缺项、越界或失败用 `fail`，须人裁决用 `ask`。不改提交、不合并。
