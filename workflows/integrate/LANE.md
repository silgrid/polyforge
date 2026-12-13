---
lane: integrate
format: 1
summary: 对一个目标分支自上批以来的落地做全量门禁和归因。
acceptance: none
max_rework: 3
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
    run: session
    brief: steps/review.md
    budget: 30m
    back: [repair]
  - id: land
    run: session
    brief: steps/land.md
    budget: 20m
  - id: full-gate
    run: session
    brief: steps/full-gate.md
    budget: 150m
    back: [repair]
    owes: [{evidence: full-gate}]
    hub: {verbs: [get, list, batch, file], attrs: [known_red, claim_for]}
  - id: close
    run: session
    brief: steps/close.md
    budget: 15m
    hub: {verbs: [get]}
  - id: wrap
    run: session
    brief: _shared/steps/wrap.md
    budget: 20m
    owes: [{file: artifacts/wrap.md}]
---
# integrate

## 目标
验证已落地的批次，不阻塞继续落地。每个分支同时只做一个批次。

## 正常路径
collect → land → full-gate → close → wrap；返工才插入 repair → review。

## 步骤
用 `pf run landings --project <项目>`、`pf run known-red list --project <项目>` 给 collect 提供依据。collect 固定各仓目标 head，按第一父链列上批以来落地，读取活跃已知红和偶发史。repair 只在固定提交上另开分支改测试或文档，review 独立审修改。land 在锁内落地修补并记录门禁用的提交。
full-gate 在固定提交上用 `pf step run --heavy` 留 full-gate 证据。全绿标记 `green/<日期>-<序号>`；失败按下节归因。close 登记结果、提交和后续票，wrap 汇总结论并收尾。

## 何时问人
正常判断不问人；不可修的失败走建票，不等人工放行。

## 硬底线
先排除 AIHub 本分支仍有效且匹配的已知红；剩余失败只有同提交同命令单独重跑三次均通过、按原并行度整条命令对照也通过且此前未判偶发才可记偶发，保留全部证据。`new_red` 是排除已知红和偶发后仍失败的检查。
按落地二分定位首次失败，不拆落地。每个责任落地建一张紧急修复票指派报告人，无法归因的单列；用 `pf run known-red open --project <项目> --data @文件` 在 AIHub 登记已知红，已恢复的用 `close` 销账。仅已知红仍为 red，`new_red` 为 false；空批次记 empty，不伪造门禁记录。不得把未判定或未放行的红写成绿。

## 返工与停票
仅当全部新增红均定位且只改测试或文档即可解决时回 repair；人工合并、修补拒绝或未能落地时改走建票；审查不通过也回 repair。超限停票并记录未解决项，不能重跑到绿。
