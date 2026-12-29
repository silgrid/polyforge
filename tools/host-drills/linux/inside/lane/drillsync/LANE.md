---
lane: drillsync
format: 1
summary: 演练用，一个步骤交接后跑一次同步。
acceptance: none
steps:
  - id: work
    run: session
    brief: step.md
  - id: sync
    run: tool:sync
---
# drillsync
## 目标
演练主机更新时有票在同步。
## 正常路径
work 交接后同步，同步完结束。
## 步骤
work 等信号后交接；sync 同步仓库。
## 何时问人
不问。
## 硬底线
无。
## 返工与停票
不返工。
