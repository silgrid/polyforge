---
lane: t-line
format: 1
summary: 核对放行依据
steps:
  - id: a
    run: session
    brief: step.md
    owes: [{ evidence: a }]
  - id: b
    run: session
    brief: step.md
    owes: [{ evidence: check }]
  - id: c
    run: session
    brief: step.md
    owes: [{ evidence: c }]
---
## 目标
核对放行依据，每个决定说明理由并引用本轮证据号。
## 正常路径
a → b → c，c 通过后 done。
## 步骤
每个会话交接后先 run check 本步；核对交接和证据退出码，再决定。缺项只退回本步补。
## 何时问人
b 的 check 红则问 owner 并 park，明确同意后才可例外。
## 硬底线
进 c 必须有当前 head 上 label=check、exit=0 的证据；唯一例外是决定中用 --per-owner 引用本票 owner 明确放行的原话消息号，并附红证据号。
## 返工与停票
无法继续就问 owner 并 park，不跳步。
