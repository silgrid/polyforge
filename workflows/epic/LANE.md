---
lane: epic
format: 1
summary: 子票全部落地后复核总体验收，合入默认分支。
branch: epic/{seq}
max_rework: 2
done: [{evidence: plan-full}]
steps:
  - id: verify-children
    run: session
    brief: steps/verify-children.md
    budget: 10m
  - id: sync
    run: tool:sync
    brief: steps/sync.md
    budget: 20m
  - id: build
    run: session
    brief: steps/build.md
    budget: 60m
  - id: review
    metric: review
    run: session
    brief: steps/review.md
    budget: 30m
    back: [build]
  - id: verify
    metric: verification
    run: session
    brief: steps/verification.md
    budget: 150m
    back: [build]
    owes: [{evidence: plan-full}]
  - id: publish
    run: tool:publish
    back: [build]
  - id: merge
    run: tool:merge
    back: [sync]
---
# epic

## 目标
以父票序号对应的子票分支为基础，统一验收并落地。

## 正常路径
verify-children → sync → review → verify → publish → merge，由启动智能体收尾。仅返工时插入 build。

## 步骤
用 `pf agent start --role step <票> verify-children --context '<认领时子票清单、当前状态和落地事实>'` 交付，verify-children 对照每张票的落地记录。sync 先汇入子票分支再同步目标，冲突开同名会话处理；返回 `waiting` 是在排队，收轮等 `landing.granted`。build 沿用计划仅修接缝。review 看总体验收、落地记录、PR 正文和最终差异，不重审子票内部。
verify 用 `pf step plan` 取全量计划，逐条 `pf step run` 留 plan-full 证据。核对后用 `pf run publish <票>`、`pf run merge <票>`，合并前工具先查 plan-full 在当前 head 上全部通过，没过就拒绝并逐项列出，补齐再跑；补不上时，owner 已正式答复放行过这几项的直接带那条消息号，不再停票问一次，没有才问，放行时 `--heads` 和 `--per-owner <消息号>` 一起带；若声明 `owner-review:` 先停票等用户过目通过；人工合并时只核实内容并登记，跳过合并则保留 PR，落地记录附子票；由启动智能体收尾。

## 何时问人
子票清单改变、验收冲突或要跳过检查时停票问 owner。

## 硬底线
每步复查子票均完成且合入指定分支，未全部落地不得合并。只合全量验证过的 head；接受红灯必须引用 owner 针对该项的原话。

## 返工与停票
审查、验证、发布失败退 build。目标移动回 sync，重做后续核验，不算返工。恢复先重新同步，超限停票等 owner。
