# Collect：固定一个分支的一批落地

读 `handoff.md`、各仓规则、启动智能体提供的落地和已知红。用 `pf step hub get <票>`、`pf step hub list --bundle integrate` 核准本票目标和同分支批次。未指定分支就用各仓默认分支；同分支另有未完批次就停，不开第二批。

- 找上一个完成批次的截止提交，逐仓固定本次目标 head。用 `pf step run --repo <仓> --label collect -- git log --first-parent --reverse <起点>..<终点>` 核实落地顺序。首次按本票起点，无起点说明历史范围。不能用正在移动的远端引用充当终点。
- 每个第一父链提交是一项，包括人工直接提交。优先落地记录，再看项目票号和仓库 `.polyforge/landings.conf`。保留无票提交及可追溯作者，不能因缺票漏列。几个项目共用仓库时，落地里会有别的项目的票：只记票号，不去读它，报告人写提交作者。
- 写 `artifacts/integrate/batch.json`，含分支、起止提交、落地和相关票、报告人、待验证仓、活跃已知红和本分支偶发史。重启先对照已固定边界，不随新落地扩批。

用 `pf step handoff --status done --body @文件` 给出记录、落地数、仓和证据号；空批次列明依据。范围无法确定用 `fail`，不问人、不修改目标。
