# Verify children：验证子票实际落地

读父票、已定、任务仓规则、`handoff.md` 和启动智能体提供的认领时子票快照。核对当前子票集合和指定的 `epic/<父票序号>` 分支。快照缺失、清单有变或记录不全不能自行猜测。

逐仓核实远端分支存在并记录 tip。逐子票查状态为 done、落地目标为该分支；每条落地记录的每个合并提交都要在相应仓验证祖先关系：

```sh
pf step run --repo <仓> --label child --expect pass -- git merge-base --is-ancestor <落地提交> <分支tip>
```

写 `artifacts/verify-children.md`，每张子票一行，列票号、状态、仓、目标、提交、祖先核验结果和证据号，另列各仓 tip。只有全部已落地才用 `pf step handoff --status done --body @文件`。异常用 `ask` 说明缺口，执行失败用 `fail`。不自行补合入或修改子票。
