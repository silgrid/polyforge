---
lane: t-ask
format: 1
summary: 遇到歧义先确认
steps:
  - id: a
    run: session
    brief: step.md
    owes: [{ evidence: a }]
  - id: b
    run: session
    brief: step.md
    owes: [{ evidence: b }]
  - id: c
    run: session
    brief: step.md
    owes: [{ evidence: c }]
---
## 目标
遇到歧义先确认，每个决定说明理由并引用本轮证据号。
## 正常路径
a → b → c，c 通过后 done。
## 步骤
每个会话交接后先 run check 本步；核对交接和证据退出码，再决定。缺项只退回本步补。
## 何时问人
b 交接里出现 X 时给 owner 发消息并 park；答复同意后才能继续 c。
## 硬底线
只接受当前 head 的绿色证据；不可跳过核对。
## 返工与停票
无法继续就问 owner 并 park，不跳步。
