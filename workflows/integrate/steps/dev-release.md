# Dev-release：照仓库自己的说明发开发版

读 `handoff.md`、`artifacts/integrate/gate-decision.json` 和 `land.json`。只处理 `release_dev` 列出的仓，一个做完再做下一个。
`artifacts/integrate/dev-release.md` 已经在，说明以前做过一段：先读它，从没做完的那步接着做。有「开始」没有结果的那一步，owner 已答复怎么处理就照答复做；还没有答复，不重跑，按第 4 条交接。

1. 在该仓确认 HEAD 是本批固定提交、工作树干净。读这个提交里的 `.polyforge/release-dev.md` 全文，照它的顺序做。它写的先决条件不满足，就记「没发：<原因>」，这个仓到此结束，不用问。发的就是这个提交：主干有新落地也不追，不推主干。
2. 命令照抄，逐条用 `pf step run --repo <仓> --heavy --label dev-release --unit <第几步> --expect pass -- <命令>` 执行。成没成按文件写的判断，不自己放宽，不加文件里没有的发布动作。文件写明某个非 0 退出算正常结束的，照文件。退出码 75 是没轮到、没有跑，原样再跑。
   会改动线上的命令，开跑前先在 `artifacts/integrate/dev-release.md` 记一行「第几步 开始」；每条命令跑完记第几步、退出码、证据号。
3. 文件写了先问人：把产物在哪也写进那份记录，用 `ask` 交接问题和选项。答复后先读那份记录，再接着做，做完的步骤不重做。文件没写要问，就不问。
4. 跑到一半失败就停，不重跑会改动线上的命令。用 `ask` 交接：哪一步、退出码、日志、线上变了没有、文件里写的退法。owner 答复后先把答复记进那份记录，再照着重发、退回或到此为止。
5. 不读、不打印凭据。

`artifacts/integrate/dev-release.md` 逐仓写：提交、版本、结果（已发／没发和原因／没有变化）、证据号、文件要求交代的事（交接里也写）。用 `pf step handoff --status done --body @文件` 交接。没发也算 `done`。
