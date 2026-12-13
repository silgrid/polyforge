---
lane: t-tool
format: 1
summary: 串行落地本票变更
steps:
  - id: a
    run: session
    brief: step.md
    owes: [{ evidence: a }]
  - id: sync
    run: tool:sync
  - id: publish
    run: tool:publish
  - id: merge
    run: tool:merge
---
## 目标
串行落地本票变更，每个决定说明理由并引用本轮证据号。
## 正常路径
a 提交 → sync → publish → merge，合入后 done。
## 步骤
每个会话交接后先 run check 本步；核对交接和证据退出码，再决定。缺项只退回本步补。
## 何时问人
无法恢复时问 owner。
## 硬底线
a 的证据必须绿。持有落地锁才可落地，合入核对过的提交，不重复合入。
## 返工与停票
重启后续开中断会话或重试中断工具；锁丢失或 base-moved 回 sync，不计返工。
