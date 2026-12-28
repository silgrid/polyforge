---
lane: integrate
format: 1
summary: 对一个目标分支自上批以来的落地做全量门禁和归因。
acceptance: none
max_rework: 3
done: [{file: artifacts/integrate/gate-decision.json}]
steps:
  - id: collect
    run: session
    brief: steps/collect.md
    budget: 20m
    hub: {verbs: [get, list]}
  - id: repair
    run: session
    brief: steps/repair.md
    budget: 60m
  - id: review
    metric: review
    run: session
    brief: steps/review.md
    budget: 30m
    back: [repair]
  - id: sync
    run: tool:sync
  - id: publish
    run: tool:publish
  - id: merge
    run: tool:merge
  - id: land
    run: session
    brief: steps/land.md
    budget: 20m
  - id: full-gate
    run: session
    brief: steps/full-gate.md
    budget: 150m
    back: [repair]
    owes: [{evidence: full-gate}, {file: artifacts/integrate/gate-decision.json}]
    hub: {verbs: [get, list, batch, file], attrs: [known_red, claim_for]}
  - id: dev-release
    run: session
    brief: steps/dev-release.md
    budget: 120m
    owes: [{file: artifacts/integrate/dev-release.md}]
    hub: {verbs: [get]}
  - id: close
    run: session
    brief: steps/close.md
    budget: 15m
    hub: {verbs: [get]}
---
# integrate

## 目标
验证已落地的批次，不阻塞继续落地。每个分支同时只做一个批次。

## 正常路径
collect → land → full-gate → close，由票管家收尾。首次和没有修补时从 collect 直接选 land，跳过修补、评审和全部落地工具。仅 full-gate 认定本批可修时走 repair → review → sync → publish → merge → land → full-gate。

full-gate 全绿，而且 `artifacts/integrate/gate-decision.json` 的 `release_dev` 不空，先走 dev-release 再走 close；其余直接走 close。只有已知红也算红，不发。发的是本批固定提交，主干已有新落地也不追头、不推主干。

## 步骤
用 `pf run landings --project <项目>`、`pf run known-red list --project <项目>` 给 collect 提供依据。collect 固定各仓目标 head，按第一父链列上批以来落地，读取活跃已知红和偶发史。repair 只在固定提交上用本票分支改测试或文档。每轮新开 review 独立审修改，核对逐项复验、`artifacts/review.md` 和 `artifacts/integrate/repair-plan.json`。

### 仅本轮已审修补：管家落地

1. 先查 `pf run show <票>`。工具遍历全部任务仓。对照 `claim.json` 的 `lane.repos`，逐仓核实目标、票分支和干净 head。修补仓从本批固定提交起步，只含本轮获准且已审的修补；其余仓必须仍在各自固定提交。至少一仓有修补。先复核各仓远端目标仍在固定提交。人工合并（`merge.by = human`）、跳过合并、拒修、清单过期或核对不符时跳过三个工具，交回门禁建票。
2. 逐步用 `pf run decide` 记录决定、证据号和当前轮次。`pf run sync <票>` 取得落地锁，返回 `waiting` 是在排队，收轮等 `landing.granted`。逐仓比对返回的 `base` 与本批固定提交、`head` 与独立评审通过的提交。任一基线移动、冲突或 head 改变即停止，不能把同步产生的新内容当作已审修补。
3. 全部相符才 `pf run publish <票>`。逐仓核对修补 PR 和已审 head，未修仓应为 `unchanged`。核实映射与评审交接完全一致，再从胶囊根用 `pf run merge <票> --heads @artifacts/integrate/reviewed-heads.json` 指明评审给出的完整映射。由工具在锁内检查目标并合入，返回后释放锁。每个要合入的提交要有通过的证据或 done 交接，否则工具拒绝并列出缺项，锁不放；补齐再跑，补不上时，owner 已正式答复放行过这几项的直接带那条消息号，不再停票问一次，没有才按「返工与停票」停票；放行时 `--heads` 和 `--per-owner <消息号>` 一起带。`gate-decision.json` 由后面的 full-gate 产出，合并前不查。只认逐仓 `merged` 的实际合入提交；`waiting`、`base-moved` 或部分成功都不算全部落地。
4. 将逐仓结果和 PR 用 `pf agent start --role step <票> land --context '<逐仓结果和 PR>'` 交 land。land 只核实并记录门禁用的提交，不执行落地。

### 门禁和收尾

full-gate 在固定提交上用 `pf step run --heavy` 留 full-gate 证据，计划标了独占的用 `--exclusive`。失败按下节归因。close 登记结果、提交和后续票，由票管家收尾：把 dev-release 交代的事写进 `artifacts/wrap.md` 的遗留；全绿标记 `green/<日期>-<序号>` 由 `pf run wrap` 打到远端，不用自己打。

## 何时问人
正常判断不问人；不可修的失败走建票，不等人工放行。
dev-release 交接 `ask` 时，把它的问题和选项原样写进 `--park --question '<问题>' --option '<选项>'`（每个选项一个 `--option`），发给 owner 并停票；答复后用 `pf agent start --role step <票> dev-release --resume --context '<答复原文>'` 续同一个会话。

## 硬底线
先排除 AIHub 本分支仍有效且匹配的已知红；剩余失败只有同提交同命令单独重跑三次均通过、按原并行度整条命令对照也通过且此前未判偶发才可记偶发，保留全部证据。`new_red` 是排除已知红和偶发后仍失败的检查。
按落地二分定位首次失败，不拆落地。每个责任落地建一张紧急修复票指派报告人，无法归因的单列；full-gate 把要登记的写成 `artifacts/integrate/known-red.json`。管家把 `wi` 填成建好的票号，在胶囊根用 `pf run known-red open --project <项目> --data @artifacts/integrate/known-red.json` 在 AIHub 登记已知红；已恢复的用 `pf run known-red close --project <项目> --data @artifacts/integrate/known-red-close.json` 销账。一份文件一张修复票，有几份就逐份跑。仅已知红仍为 red，`new_red` 为 false；空批次记 empty，`gate-decision.json` 照写，不伪造运行证据。不得把未判定或未放行的红写成绿。

## 返工与停票
重启先核对台账、实际 PR 和目标历史，已落地的不重复发布或合并。整组均未落地且仍满足本轮前提才从 sync 重新拿锁、逐仓复核。锁丢失、状态不明或持锁期间无法继续时用 `pf run decide <票> --park --question '<一句话问题>' --option '<选项>' --why <理由> --expect <当前步骤>@<轮次>` 停票释锁，保留现场；停票与提问是同一操作，工具把问题和选项作为唯一一条消息发到 owner 信箱；没有现成的选项就不写 `--option`。已确认部分落地或拒修时经 land 记实，未解决项交门禁建票。

dev-release 失败不算返工，停票问人。它没交接就停了（超时、重启、会话断）时续开一次：会改动线上的命令有「开始」没有结果，就只报告现状、停票问人，不重发。owner 说不发或不再继续，只对问到的那个仓：`release_dev` 里还有没处理的仓就续开接着做，没有就去 close，批次照样是绿的。

仅当全部新增红均定位且只改测试或文档即可解决时回 repair；人工合并、修补拒绝或未能落地时改走建票；审查不通过也回 repair。超限停票并记录未解决项，不能重跑到绿。
