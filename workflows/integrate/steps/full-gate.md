# Full gate：执行、隔离复跑、归因和交付

读 `handoff.md`、仓规、`artifacts/integrate/batch.json` 和 `land.json`，核准实际提交、门禁仓、环境、前次拒修和偶发史。无门禁仓时记空批次，不造运行证据，仍按第 6 条写结论文件。

1. 在固定提交的干净树用 `pf step plan --tier full`，核准各仓全部命令、环境、镜像和审计。按指定 cwd 和 argv 执行 `pf step run --heavy --label full-gate --expect pass -- <原 argv>`；计划标了独占的，用 `--exclusive` 代替 `--heavy`，整条重跑时也一样。组内保序、组间保持项目并行条件；收齐各仓结果。约定的端到端也要有结果。缺镜像、缺工具、环境不可用、检查未执行一律记未判定，不算绿。
2. 按仓、命令、测试项和失败特征与本分支集成来源的活跃已知红对照。已知红仍执行，不混入新红。其余每项在同一提交独立隔离重跑三次，另以门禁的并行度重跑整条命令作对照，均用 `pf step run --heavy --label triage --unit <项> -- <命令>`；计划标了独占的，用 `--exclusive` 代替 `--heavy`。全过且历史未判偶发才记偶发；仅剩偶发还要重过完整门禁。保留首轮和每次复跑的证据号。
3. 对剩余红在起点验证，再按第一父链落地二分，以相同检查定位首次同样失败。逐次记录实际提交、命令、日志和证据号，不拆落地。起点已红归 pre_existing；无法归因单列，不强指责任人。
4. 全部新红可定位且仅需修测试或文档时，写 `artifacts/integrate/repair.json`：本次固定提交、每项的仓、测试、责任票、路径、日志摘录和复跑命令。交接 `fail` 供启动智能体判断返工。审计红、端到端环境问题、人工合并模式、拒修或未落地修补均不走此路。
5. 其余按车道结算。每个责任落地一张紧急修复票，关联原票，`claim_for` 指向报告人，验收列全复跑命令。无归因和原有红按类别分开。通过 `pf step hub batch @artifacts/integrate/full-gate-ops.json` 仅提交授权的本项目建票操作；重入先核对已登记的票。交启动智能体登记和销账的已知红写成文件，格式见文末。原记录所有测试通过才 fixed；修复票已落地仍红则 not_fixed，另交原责任人。不得重复建票。门禁通过但输出里列了偶发项时，读出清单，照本条的建票操作每条建一张草稿票，标题「门禁偶发：<测试名>」，写明测试、提交和日志；先用 `pf step hub list` 查，同名票没结束就不建，把票号和要补的内容写进交接，由启动智能体用 `pf file comment` 补上（这一步不能写评论）。
6. 写 `artifacts/integrate/gate-decision.json`，含逐仓提交、检查、证据、偶发、归因、修复票、已知红变动和 `new_red`；空批次也写，注明是空批次和依据。另写一项 `release_dev`，列出固定提交里有 `.polyforge/release-dev.md` 的仓（在各仓用 `git cat-file -e <提交>:.polyforge/release-dev.md` 查），没有就写空数组。仅已知红仍是 red，不得写 green。

结算完成用 `pf step handoff --status done --body @文件`，明确区分完成结算和门禁通过。缺证据、未判定或写入失败用 `fail`。不问人、不改产品、不替人放行。

## 已知红的文件

一份文件写一张修复票。第一张用下面的文件名，再有就在 `.json` 前加 `-2`、`-3`，在交接里列全。
新建的票在本步交接后才有票号：登记文件的 `wi` 先写建票用的 key，启动智能体按票正文里的 `integration-ticket-key: <key>` 找到票，换成票号。

登记，`artifacts/integrate/known-red.json`：

```json
{"wi": "<修复票的 key 或票号>", "tests": [{"repo": "<仓>", "command": "<原命令>", "unit": "<测试项>"}], "batch": "<本批的票>", "source": "l2"}
```

`source` 写在哪里发现的，只有两种：`"source": "l2"` 是集成批次的整套门禁里发现的，本步都写它；`"source": "l3"` 是发版核验里发现的。

销账，`artifacts/integrate/known-red-close.json`，`state` 只写 `fixed` 或 `not_fixed`：

```json
{"wi": "<修复票的票号>", "state": "fixed", "batch": "<本批的票>"}
```
