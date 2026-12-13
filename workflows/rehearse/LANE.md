---
lane: rehearse
format: 1
summary: 在测试目标演练默认分支的发布流程，不实际发布。
acceptance: none
exclusive: true
steps:
  - id: rehearse
    run: session
    brief: steps/rehearse.md
    budget: 200m
    hub: {verbs: [get, list]}
    owes: [{evidence: rehearsal}]
  - id: settle
    run: session
    brief: steps/settle.md
    budget: 1440m
    hub: {verbs: [get, list, batch, file], attrs: [known_red, claim_for]}
  - id: close
    run: session
    brief: steps/close.md
    budget: 15m
---
# rehearse

## 目标
对各任务仓库最新默认分支提交完整演练，一项目同时一张。

## 正常路径
rehearse → settle → close。

## 步骤
管家用 `pf run landings --project <项目>` 和 `pf run known-red list --project <项目>` 提供落地与已知红事实。rehearse 固定提交，按 `.polyforge/rehearsal.json` 在测试目标用 `pf step run --heavy` 留 rehearsal 证据，记每项检查。settle 对照演练来源已知红，新增红单独复跑一次，有偶发史不再判偶发；按上次绿以来的落地二分，用声明的命令重跑。管家对照修复票用 `pf run known-red open --project <项目> --data @文件` 登记，结清用 `close`。close 登记结论和提交，写 `artifacts/wrap.md`，交 `pf run wrap` 收尾。无声明则记 none，不伪造执行证据。

## 何时问人
不问人。按证据结算，无法判定也建票。

## 硬底线
只用隔离目标和一次性测试材料，停在真正发布前；不得访问生产环境。每个责任落地一张紧急票，指派报告人；无归因和无法判定分别建票，登记已知红并销掉已恢复项。

## 返工与停票
不在本批修复产品。中断从已留证据继续，无法完成则记未判定，不宣称绿。
