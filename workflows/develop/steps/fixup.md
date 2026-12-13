# Fixup：一次定向修复

读 `handoff.md`、仓规、计划和 `artifacts/review.md`。核对当前各仓 head 就是评审对象，确认判决为 fixup。仅处理列出的阻断项，逐项核对允许写入的文件；需要改方案、扩大范围或顺手修别的问题就停，交管家退 build。

每条按评审编号先复现。例如在干净测试提交上执行：

```sh
pf step run --heavy --label fixup-red --unit F1 --expect fail -- <命令>
```

确认错在该断言，不是环境问题。只修该项，提交后在干净实现提交上用原命令：

```sh
pf step run --heavy --label fixup-green --unit F1 --expect pass -- <命令>
```

不改写已评审的提交。复查差异、测试强度和覆盖，逐仓 `pf step plan --tier fast --repo <仓>`，在每条计划的 cwd 用 `pf step run --label fast --expect pass -- <原 argv>`，重活加 `--heavy`。不自行发布。

逐项列出修复范围、红绿提交、证据号、最终 head 和快检结果。全部满足用 `pf step handoff --status done --body @文件`；有遗留或越界用 `fail`，须裁定用 `ask`。不自开第二轮。
