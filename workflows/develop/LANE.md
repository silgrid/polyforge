---
lane: develop
format: 1
summary: 默认开发车道：build → review →（fixup）→ sync → verify → publish → merge → wrap，每张票自己合入默认分支。
max_rework: 2
params:
  audit: "on"
steps:
  - id: build
    run: session
    brief: steps/build.md
    budget: 60m
    owes:
      - file: artifacts/plan.md
      - file: artifacts/build/units.json
      - file: artifacts/build/change-analysis.json
      - evidence: unit-red        # 每个单元：测试提交上 expect=fail 的运行
      - evidence: unit-green      # 每个单元：实现提交上 expect=pass 的运行
      - evidence: fast            # 当前 head 上快检通过
  - id: review
    metric: review
    run: session
    brief: _shared/steps/review.md
    back: [build]
    budget: 30m
    owes:
      - file: artifacts/review.md
      - handoff: verdict          # 交接头里写 verdict: merge | fixup | redo
  - id: fixup
    metric: fixup
    run: session
    brief: steps/fixup.md
    back: [build]
    budget: 30m
    owes:
      - evidence: fixup-red
      - evidence: fixup-green
      - evidence: fast
  - id: sync
    run: tool:sync                # 有冲突时开 sync 会话（brief: _shared/steps/sync.md）解决，再 pf run sync --continue
    brief: _shared/steps/sync.md
    budget: 20m
  - id: verify
    metric: verification
    run: session
    brief: steps/verification.md
    back: [build]
    budget: 150m
    owes:
      - file: artifacts/verify/report.md
      - evidence: plan-light      # pf step plan 列出的每条命令，在当前 head 上各一条记录
  - id: publish
    run: tool:publish
    back: [build]
  - id: merge
    run: tool:merge
    back: [sync]
  - id: wrap
    run: session
    brief: _shared/steps/wrap.md
    budget: 20m
    owes:
      - file: artifacts/wrap.md
---

# develop：默认开发车道

## 目标

把一张有验收标准的票做成一组提交，合进它的目标分支（默认分支，或子票的固定目标分支），每一步都有可查的证据。
车道结束时票是 `landed`（合入了）或 `published`（项目跳过合并，PR 等人审）。

## 正常路径

build → review → sync → verify → publish → merge → wrap。review 判 `fixup` 时在 review 和 sync 之间插一次 fixup。
每一步开始前，先用 `pf run check <票> <上一步>` 核对上一步欠的产物与证据都在；各步是否完成，以「步骤」一节写明的完成条件为准。缺什么就把上一步退回去补，不要自己补。

## 步骤

### build（会话）
- 开：认领后第一步；或任何一步把票退回 build 时。退回时 `pf agent start --role step <票> build --context "<退回原因，指向证据>"`。
- 交接后跑 `pf run check <票> build`。按 `units.json` 逐单元用 `pf run evidence <票> --head <提交>` 分别查测试提交的 `unit-red` 和后续实现提交的 `unit-green`，按硬底线 5 核对；决定引用本轮 unit-red、unit-green 和 fast 的证据号（未给 `--evidence` 时工具自动引用该步最新一条）。
- build 的完成条件就一句，照做：交接 status=done，且当前 head 上有 label=fast、exit=0 的证据，即进 review；不因其他理由返工 build。
- 文档票（每条验收都是 doc、改动全在 `docs/` 或 `*.md`）：`units.json` 为 `[]`，不要求 unit-red/unit-green。

### review（会话，每轮新开）
- 开：build 交接且核对通过后。每轮都开新会话（不续上一轮的上下文）。
- 交接后读交接头的 `verdict`：
  - `merge` → sync；
  - `fixup` → fixup（同一 review 轮只一次 fixup；fixup 之后不再回 review）；
  - `redo` → 退回 build：`pf run decide <票> --rework build --why … --expect …`，再 `pf agent start --role step <票> build --context '<review 的阻断项编号>'`。

### fixup（会话）
- 只在 review 判 fixup 后开。每条阻断项都要有先红后绿的修复（`fixup-red`/`fixup-green`），且只改 review 指出的范围。
- 交接后跑 `pf run check <票> fixup`。逐项用 `pf run evidence <票> --head <提交>` 分别查测试提交的 `fixup-red` 和后续实现提交的 `fixup-green`，按硬底线 5 核对。全部符合且当前 head 的 `fast` 通过才进 sync；否则退回 build（fixup 只有一轮）。

### sync（工具）
- `pf run sync <票>`：把目标分支合进票的分支，并拿住落地锁（到 merge 或停票时放）。
- 结果是 `ff`/`merged` → verify。结果有冲突 → 开 sync 会话解决（它在会话里 `pf step run` 跑受影响的快检），会话交接后 `pf run sync <票> --continue`；
  工具拒绝残留冲突标记或丢掉两边都有的行，拒绝就把同一个 sync 会话续开（`--resume`）并附上拒绝原因。

### verify（会话）
- 开：sync 之后。步骤 AI 先 `pf step plan --tier light`（每个改动仓的计划命令 + change-analysis 列出的测试，只增不减），
  再对每条命令 `pf step run --label plan-light ...`。
- 交接后 `pf run check <票> verify`：每条计划命令在当前 head 上都有记录。
  - 全部 exit 0 → publish。
  - 有红：读 `artifacts/verify/report.md` 和对应日志。能定位到本票的改动 → 退回 build：`pf run decide <票> --rework build --why … --expect …`，再 `pf agent start --role step <票> build --context '<证据号>'`。
    定位不到 → 按「硬底线」2–4 判断是偶发还是早就红；都不是 → 问 owner。
  - 同一 head、同一 units.json、同一 change-analysis 的上一轮已经红过：不要再跑一遍，直接问 owner（重跑 / 接受红 / 取消）。

### publish（工具）
- `pf run publish <票>`：推分支（只快进），开或更新 PR。工具扫推送内容里的密钥形状，有就拒绝 → 退回 build。计划或交接声明 `owner-review:` 时列出产物与 PR，停票等 owner 原话确认过目后再合并。

### merge（工具）
- 合并前再 `pf run check <票> verify`，并确认 sync 之后票的 head 没变。
- `pf run merge <票>`：在落地锁内把 PR 按「验证过的 head」合入；结果是 `base-moved`（锁外有人推了目标分支）→ 回 sync（不算返工）。
- 项目设了 `merge.by = "human"`：工具不合并，只等人合入后核对内容并登记；只有合并提交才能落地：选择 Create a merge commit，拒绝 Rebase and merge 和 Squash and merge。合并提交须在目标分支历史中，第二父提交须为验证过的 head。确认落地后与自动合入一样进入下一集成批次。PR 被关或内容不符 → 问 owner。
- 项目设了跳过 merge：publish 之后直接 wrap，票的结果是 `published`。未落地的 PR 不进入集成批次。

### wrap（会话）
- 最后一步。会话写 `artifacts/wrap.md`（结论、跟进事项）；交接后 `pf run wrap <票>` 写收尾属性、跟进台账（同类事项第二次出现自动建「编码成检查」票）。

## 何时问人

（`pf run decide <票> --park --question '<一句话问题>'`，工具同一操作把问题发给 owner 并停票）

- 红灯定位不到、又不是偶发或早就红；
- 要削弱任何保证：跳过、删除、放宽测试或检查；
- 票的验收或「已定」不够判断，步骤 AI 也问不出答案；
- 返工次数到上限（守卫层会直接停票，你写清楚卡在哪）；
- 人工合并模式下 PR 被关或内容不符。

## 硬底线

（每条都要在 `pf run decide` 的 `--why` 里点名你依据的证据号）

1. **只合并验证过的 head**：`fast`、`plan-*` 和最终验证都必须用各自检查时的当前 head，不能沿用历史结果。merge 前，verify 的计划命令在当前 head 上全部有记录且 exit 0；head 变了就回 sync。
2. **红灯只有 owner 能放行**：接受任何红，`pf run decide` 必须带 `--per-owner <owner 消息号>`，并且那条消息说的就是这几个红。
3. **偶发**：一个失败的检查在同一 head 上用同一命令重跑一次通过，才算偶发；两次运行的证据号都写进决定。
   同一张票同一个检查第二次偶发，当真红处理。
4. **早就红**：只有在目标分支的基线 head 上用同一命令复现出同样的失败（有证据号），才算早就红；否则算本票的红。
5. **先红后绿**：只认本票本轮、对应步骤和仓库的同一单元或修复项。核对提交顺序和实际测试命令：测试提交上 `expect=fail` 且退出码非零，后续实现提交上同一命令 `expect=pass` 且退出码为 0。
   `run check` 按当前 head 判断，历史红绿记录可能显示 `stale`；须用 `run evidence --head` 按上述提交逐条核实，不要求实现头上再跑红。证据缺失、与本轮不符或无法核实都退回 build。
6. 不替步骤补产物，不手工合并，不改写已有提交历史，不读凭据。

## 返工与停票

- 「返工」= 把票退回到它已经走过的一步（`pf run decide --rework <步>`）。守卫层计数，超过 `max_rework` 直接停票等 owner。
- merge 报 `base-moved`、sync 冲突后的续开、偶发重跑：不算返工，用 `--next`。
- 步骤会话没交接就结束（崩溃、超时、模型不可用）：同一原因续开一次（`--resume`）；第二次还这样就问 owner。
