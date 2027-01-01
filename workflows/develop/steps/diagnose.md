# Diagnose：为验证失败归因

只在 `verify` 脚本出现红灯后派你。读 `artifacts/verify/report.md`、失败证据的日志（`artifacts/runs/<n>.log`）、`handoff.md`、`artifacts/build/units.json`、`artifacts/build/change-analysis.json` 和仓规，不修改实现代码，不提交。

1. **看日志归因**：对照本票改动和失败日志，给出明确原因、相关路径与行号、以及证据号。
2. **区分三类情况**：
   - **本票改动导致**（含本票同一检查第二次偶发）：写明原因和 build 需要修的具体点，用 `pf step handoff --status fail --body @文件` 交接。
   - **疑似早就红**：在不改动任务树的前提下，到隔离的 worktree 里切到目标分支基线，用相同命令和对应目录跑一次 `pf step run --label diagnose-base --expect fail -- <原 argv>`（重活加 `--heavy`，独占加 `--exclusive`）。容器检查的原 argv 若包含任务树的绝对挂载路径（如 `docker run ... -v <任务树>:/repo ...`），把 `-v` 的宿主机路径替换为基线 worktree 路径，保留镜像、容器内检查命令与 `--heavy`/`--exclusive` 要求。基线复现出相同失败特征并留有证据号，写清两条证据号，用 `pf step handoff --status ask --body @文件` 交给用户决定；复现不出来仍按本票红处理。
   - **归因不清或环境问题**：说明排查事实、证据号和可选处理方案，用 `pf step handoff --status ask --body @文件` 交由用户决定。
3. **单条补跑**：只有在不改代码且确需对同一提交复核单条失败检查时，才在原目录按原参数用 `pf step run --label plan-light --unit <检查名> --expect pass -- <原 argv>`（保留 `--heavy` / `--exclusive`）补跑，把新证据号更新到 `artifacts/verify/report.md`，全绿才用 `status: done` 交接。**同一张票同一检查第二次偶发禁止通过补跑放行，必须按本票红交 `fail` 退回 `build`。** 不得删减、跳过、放宽检查或自行放行红灯。
