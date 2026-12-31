# Build：只修父票集成接缝

本步仅在返工时运行。读 `handoff.md`、父票计划与验收、仓规、`artifacts/verify-children.md` 和最新评审或验证记录。核实子票清单、落地和目标未变。沿用既定方案，逐项列需修复的跨子票交互和验收缺口，不重做子票内部功能。若必须改方案或补子票，交给启动智能体问人。

在各仓父票分支上先提交能复现接缝问题的测试，再提交修复。每项用同一命令在两个干净提交上取证：

```sh
pf step run --heavy --label unit-red --unit <项> --expect fail -- <命令>
pf step run --heavy --label unit-green --unit <项> --expect pass -- <命令>
```

红必须到达预期断言；文档修正跑对应校验。同步关联说明、测试覆盖声明和仓规要求的联动文件。用 `pf step plan --check-carries` 和 `pf step plan --tier fast` 核实范围，按计划 cwd 逐条 `pf step run --label fast --expect pass -- <原 argv>`，重活加 `--heavy`。不改写历史、不推送。

列每个退回项的回应、改动路径、提交和证据号。用 `pf step handoff --status done --body @文件`；未解决用 `fail`，需裁定用 `ask`。
