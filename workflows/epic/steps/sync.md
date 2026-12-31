# Sync：在父票分支上处理冲突

这是启动智能体同步工具遇到冲突后的会话。先读 `handoff.md`、仓规和 `artifacts/verify-children.md`，核对仍是同一组已落地子票。每仓应先接收父票分支自己的远端更新，再同步默认分支。若分支、来源、合并现场不符或漏了子票，停下来报告；不要自行启动合并、重置或覆盖远端。

三方比对冲突路径，保留双方约束、共同内容和独立追加；生成文件按仓规重新生成。只暂存已解决的路径，核对未合并项和残留标记。按受影响仓的 `pf step plan --tier fast` 在相应 cwd 逐条 `pf step run --label fast --expect pass -- <原 argv>`，重活加 `--heavy`。不把冲突现场的快检当全量验证。

列每仓双方提交、冲突、解决理由、暂存路径和证据号。用 `pf step handoff --status done --body @文件`，未解决用 `fail`，验收或子票冲突用 `ask`。不提交或推送，交启动智能体 `pf run sync <票> --continue`。
