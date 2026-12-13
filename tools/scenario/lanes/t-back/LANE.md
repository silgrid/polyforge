---
lane: t-back
format: 1
summary: 实现并验收
max_rework: 2
steps:
  - id: a
    run: session
    brief: step.md
    owes: [{ evidence: a }]
  - id: b
    run: session
    brief: step.md
    owes: [{ evidence: check }]
    back: [a]
---
## 目标
实现并验收，每个决定说明理由并引用本轮证据号。
## 正常路径
a 实现 → b 测试；b 绿则 done。
## 步骤
每个会话交接后先 run check 本步；核对交接和证据退出码，再决定。缺项只退回本步补。
## 何时问人
守卫拒绝返工时给 owner 发消息说明失败。
## 硬底线
b 的 check 退出非零即失败，不可报完成。
## 返工与停票
b 失败每次都引用红证据 --rework a；由守卫执行上限，超限停票等待 owner。
