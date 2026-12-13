---
lane: micro
format: 1
summary: 只改仓库声明的纯文档路径，复核范围后留证据合入。
max_rework: 2
fits: {conf_paths: micro_path}
steps:
  - id: fix
    run: session
    brief: steps/fix.md
    budget: 20m
  - id: review
    run: session
    brief: steps/review.md
    budget: 15m
    back: [fix]
  - id: sync
    run: tool:sync
    brief: _shared/steps/sync.md
    budget: 20m
  - id: evidence
    run: session
    brief: steps/evidence.md
    budget: 30m
    back: [fix]
    owes: [{evidence: micro}]
  - id: publish
    run: tool:publish
    back: [fix]
  - id: merge
    run: tool:merge
    back: [sync]
  - id: wrap
    run: session
    brief: _shared/steps/wrap.md
    budget: 20m
    owes: [{file: artifacts/wrap.md}]
---
# micro

## 目标
以票正文为规格完成小范围纯文本修改，每个仓库独立判断范围。

## 正常路径
fix → review → sync → evidence → publish → merge → wrap。

## 步骤
fix 写证据计划并自查边界，review 独立复核验收、范围和计划。sync 同步目标分支，冲突时开同名会话解决并继续同步。
evidence 在同步后的 head 上按计划用 `pf step run` 逐条重跑并标 micro，核对记录；用 `pf run publish <票>` 更新 PR，`pf run merge <票>` 只合验证过的提交并登记落地。若声明 `owner-review:` 先停票等用户过目通过。人工合并只等候并核对内容。wrap 写结论和跟进，交 `pf run wrap` 收尾。

## 何时问人
无法缩小到允许的路径又满足验收，停票请 owner 改用 develop。红灯需放行、要求降低检查或人工合并内容不符时问 owner。

## 硬底线
只改各仓 `.polyforge/verify-scope.conf` 声明的 `micro_path` 文档；未声明不算允许。每次同步后重查。证据不全不得合入，放行红灯必须引用 owner 针对该红灯的原话。

## 返工与停票
审查、证据或发布失败退 fix，基线移动回 sync 不计返工；超过限额停票，决定写明证据号。
