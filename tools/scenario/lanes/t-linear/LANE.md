---
lane: t-linear
format: 1
summary: 按序完成三项检查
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
按序完成三项检查，每个决定说明理由并引用本轮证据号。
## 正常路径
a → b → c，c 通过后 done。
## 步骤
每个会话交接后先 run check 本步；核对交接和证据退出码，再决定。缺项只退回本步补。
## 何时问人
会话结束未交接时用 --resume 续开一次；再无交接则发消息问 owner 并 park。
## 硬底线
只接受当前 head 的绿色证据；不可跳过核对。
## 返工与停票
无法继续就问 owner 并 park，不跳步。
