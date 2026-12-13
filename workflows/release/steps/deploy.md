# Deploy：只部署通过独立核验的版本

先读仓规、`handoff.md` 和本次核验结论。只从 `artifacts/verified-version.json` 取版本 V 和提交 C，逐项与 `artifacts/release-record.json` 对照。未获部署授权、无有效核验或两者不符立即停止。不得访问凭据内容。

逐仓确认 `.polyforge/deploy.sh` 的归属。没有规程就报告 none；多个候选全部列出并停止，不自选。执行前核实目标和当前实际服务版本，中断重入也先查状态。获取标签，在干净的 C 上按项目规程前台运行一次，把两处版本替换为同一 V：

```sh
pf step run --heavy --label deploy --expect pass -- .polyforge/deploy.sh <V> --confirm <V>
```

不要用模拟代替实际结果，不能强制、打断、擅自回滚或重复执行。按日志逐条列出 `target:` 结果和最后一行，不凭记忆推断。仅退出 0 且全部目标为 deployed 或 already_deployed 并服务 V 才成功。部分成功记 partial，逐项列失败和 not_attempted；变更前拒绝记 not_changed；回滚成功或失败分别记 rolled_back、rollback_failed，都不是通过。

用 `pf step handoff --status done --body @文件` 列版本、提交、目标结果及证据号。需人处理且尚未改变目标用 `ask`，其余异常用 `fail`，保留规程给出的人工处理指示。
