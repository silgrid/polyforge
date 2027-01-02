---
lane: develop
format: 1
summary: 默认开发车道：build ⇄ review → sync → verify（脚本，没过才派 diagnose）→ publish → merge，启动智能体收尾；每张票自己合入默认分支。
max_rework: 2
params:
  audit: "on"
done: [{handoff: verdict}, {file: artifacts/verify/report.md}, {evidence: plan-light}]
pipelines:
  - steps: [build, review]
    concurrent: [build]
    progress: artifacts/build/units.json
steps:
  - id: build
    run: session
    brief: steps/build.md
    budget: 180m                  # 包含等单元审的时间
    owes:
      - file: artifacts/plan.md
      - file: artifacts/build/units.json
      - file: artifacts/build/change-analysis.json
      - evidence: fast
  - id: review
    run: session
    brief: _shared/steps/review.md
    metric: review
    back: [build]
    next:
      - {to: sync, when: 全部审过}
    budget: 60m
    fields: {verdict: {in: [merge, redo], pass: [merge]}}
    owes:
      - file: artifacts/review.md
      - handoff: verdict
  - id: sync
    run: tool:sync
    brief: _shared/steps/sync.md
    budget: 20m
  - id: verify
    run: scripts/verify.ts
    metric: verification
    back: [build]
    next:
      - {to: publish, when: 全部通过}
      - {to: diagnose, when: 没过}
    budget: 150m
    actions: [checks]
    owes:
      - file: artifacts/verify/report.md
      - evidence: plan-light
  - id: diagnose
    run: session
    brief: steps/diagnose.md
    back: [build]
    next:
      - {to: publish, when: 补跑通过}
    budget: 60m
  - id: publish
    run: tool:publish
    back: [build]
  - id: merge
    run: tool:merge
    back: [sync]
---

# develop：默认开发车道

## 目标

把一张有验收标准的票做成一组提交，合进它的目标分支（默认分支，或子票的固定目标分支），每一步都有可查的证据。
车道结束时票是 `landed`（合入了）或 `published`（项目跳过合并，PR 等人审）。

## 正常路径

build → review → sync → verify → publish → merge → 启动智能体收尾；verify 没过才派 diagnose。
每一步开始前，先用 `pf run check <票> <上一步>` 核对上一步欠的产物与证据（diagnose 补跑后见下文）。各步是否完成，以「步骤」里写的完成条件为准。缺什么就退回去补，不要自己补。

## build 与 review 怎么配合

- 票里有「执行表」且单元不止一个时，build 每做完一个单元就发信给 review，review 审完直接回信。两边自己配合，启动智能体不转发、不审代码。
- 没有执行表，或只有一个单元：不发送审信，等 review 正式轮一次审完。
- 单元审的往来不算返工，也不算结论。结论只认 review 正式轮的 `verdict`。
- review 整张票只用一个会话，所以派 review **总带 `--resume`**。
- 收到 `member.failed`：发信告诉 build 哪个步骤没起来、什么原因，由它重发一次或把单元标为没审过。build 已经停了，就带 `--resume` 续开，把同样的话写进 `--context`。这种情况不停票，没审过的单元在正式轮补审。

## 步骤

### build（会话）
- 开：认领后第一步；或任何一步把票退回时。首次不带 `--resume`；退回时 `pf agent start --role step <票> build --resume --context '<退回原因，指向证据或阻断项编号>'`。
- 交接后跑 `pf run check <票> build`。按 `units.json` 逐单元用 `pf run evidence <票> --head <提交>` 查 `unit-red` 和 `unit-green`，按硬底线 5 核对。
- 完成条件：交接 status=done，且当前 head 上有 label=fast、exit=0 的证据，即进 review；不因其他理由返工。
- 交接里列出没审过的单元时，把名单写进派 review 的 `--context`。
- build 交接 `ask`（同一单元复审两次仍没过，或裁定不够）：票里有答案就代答并续开，没有就停票问人。
- 只改文档的单元（验收都是 doc、改动全在 `docs/` 或 `*.md`）：不要求 unit-red/unit-green，核对 `units.json` 里它的校验证据号。没有执行表的文档票，`units.json` 为 `{"format": 1, "units": []}`。

### review（会话，整张票同一个）
- 开：build 交接且核对通过后，`pf agent start --role step <票> review --resume`。
- 交接后跑 `pf run check <票> review`，再读 `verdict`：
  - `merge` → sync；
  - `redo` → `pf run decide <票> --rework build --why … --expect …`，再续开 build，附阻断项编号。修完再续开 review 复审。

### sync（工具）
- 先用 `pf agent list --wi <票>` 确认没有步骤还在回复；工具启动会停掉它们。还在回复就在本轮里隔一会儿再看，它们回完不会通知你。
- `pf run sync <票>`：把目标分支合进票的分支，并拿住落地锁（到 merge 有结果、停票，或退回 sync 之前的步骤时放；merge 出错不放）。
- 返回 `waiting` 是在排队，收轮等 `landing.granted`。
- 结果是 `ff`/`merged` → verify。结果有冲突 → 开 sync 会话解决（它在会话里 `pf step run` 跑受影响的快检），会话交接后 `pf run sync <票> --continue`；
  工具拒绝残留冲突标记或丢掉两边都有的行，拒绝就把同一个 sync 会话续开（`--resume`）并附上拒绝原因。

### verify（脚本）
- 开：sync 之后，`pf agent start --role step <票> verify`（不带模型）。
- `tool.done` 醒来后看交接状态与 `cause`：
  - `done`：`pf run check <票> verify` 确认报告和当前 head 的 `plan-light` 齐全 → publish。
  - `fail` 且**无 `cause`**（脚本跑完有红灯，或结算发现证据过期）：先看交接正文，写着「版本已变动」→ 回 sync；否则直接派 `diagnose`（`--next diagnose`），不重跑。
  - `fail` 且**有 `cause`**（`script_error`、超时、检查跑不起来等脚本自身出错）：重派一次 `verify`；第二次仍出错，停票问用户。
  - `station_restart` 中断（无交接）：重派 `verify`。

### diagnose（会话）
- 开：只在 `verify` 交 `fail`（无 `cause`）时派，`--context` 带失败名单与证据号。
- 交接后按结果决定：
  - `fail`（归因到本票改动或第二次偶发）→ `pf run decide <票> --rework build --why … --expect …`，附原因与证据号续开 build；修完要重新过 review（复审只看这次修复），再回 sync、verify。
  - `ask`（基线复现出早就红，或归因不清）→ 停票问用户，附证据号与选项。
  - `done`（在同一 head 上用原标签 `plan-light` 补跑失败检查转绿并更新 `artifacts/verify/report.md`）：先核对被补跑的检查在 `verify` 报告里不是「本票已偶发过一次」——第二次偶发禁止通过补跑放行，必须退回 build。`pf run check <票> verify` 只看 `verify` 最后一轮，不计 `diagnose` 补跑；改为用 `pf run evidence <票> --label plan-light` 核对当前 head 上每条计划命令的最后一次记录均为 exit 0（`merge` 与 `--done` 认全票 `plan-light` 记录，不必重跑整轮 `verify`），确认后直接进 publish。

### publish（工具）
- `pf run publish <票>`：推分支（只快进），开或更新 PR。工具扫推送内容里的密钥形状，有就拒绝 → 退回 build。计划或交接声明 `owner-review:` 时列出产物与 PR，停票等用户原话确认过目，再回 sync 重新拿锁，提交没变就直接合并。

### merge（工具）
- 合并前再 `pf run check <票> verify`，并确认 sync 之后票的 head 没变。工具自己也会查 `done` 的三项，和每个要合入的提交有没有通过的证据或 done 交接；没过就拒绝并逐项列出，不改任何东西。补齐后直接再跑一次；补不上就看用户有没有正式答复放行过这几项：有就直接带那条消息号，不再停票问一次；没有才问。放行时 `--heads` 和 `--per-owner <消息号>` 一起带。
- `pf run merge <票> --heads '{"<仓名>":"<已验证的完整提交号>"}'`：在落地锁内把 PR 按「验证过的 head」合入；工具自己等目标分支规则要求的必要检查（多仓合计最多 90 秒），不要另外等全部检查。非必要检查不等不拦，只在结果里列出。结果是 `base-moved`（锁外有人推了目标分支）→ 回 sync（不算返工）；等检查超时或网络断开 → 直接再跑一次，不用回 sync；必要检查失败 → 不重试合并，按车道返工或问人（报错带检查名）。
- 项目设了 `merge.by = "human"`：工具不合并，只等人合入后核对内容并登记：返回 `waiting` 就停票请用户合入，他回复后再跑一次；只有合并提交才能落地：选择 Create a merge commit，拒绝 Rebase and merge 和 Squash and merge。合并提交须在目标分支历史中，第二父提交须为验证过的 head。确认落地后与自动合入一样进入下一集成批次。PR 被关或内容不符 → 问用户。
- 项目设了跳过 merge：publish 之后直接收尾，票的结果是 `published`。未落地的 PR 不进入集成批次。

## 收尾

merge（或跳过合并时的 publish）成功后，由启动智能体按手册「收尾」一节做，不派会话。`artifacts/wrap.md` 除通用内容外，还要写：
- 每个单元的提交、谁审过、最终合入的提交；
- review 正式结论和 verify 报告的证据号；
- review 记下但没拦的问题，逐条进 `wrap.json` 的 `followups`。

## 何时问人

（`pf run decide <票> --park --question '<一句话问题>'`，工具同一操作把问题发给用户并停票）

- 红灯定位不到、又不是偶发或早就红；验证脚本自身连续两次出错；
- 要削弱任何保证：跳过、删除、放宽测试或检查；
- 票的验收或「已定」不够判断，步骤 AI 也问不出答案；
- 返工次数到上限（守卫层会直接停票，你写清楚卡在哪）；
- 人工合并模式下 PR 被关或内容不符。

## 硬底线

（每条都要在 `pf run decide` 的 `--why` 里点名你依据的证据号）

1. **只合并验证过的 head**：`fast`、`plan-*` 和最终验证都必须用各自检查时的当前 head，不能沿用历史结果。merge 前，verify 的计划命令在当前 head 上全部有记录且 exit 0；head 变了就回 sync。
2. **红灯只有用户能放行**：接受任何红，`pf run decide` 必须带 `--per-owner <用户消息号>`，并且那条消息说的就是这几个红。
3. **偶发**：由 `verify` 脚本在同一 head 上重跑一次判定，两次运行的证据号都写进决定。同一张票同一个检查第二次偶发算真红，禁止通过 `diagnose` 补跑放行。
4. **早就红**：只有在目标分支的基线 head 上用同一命令复现出同样的失败（有证据号），才算早就红；否则算本票的红。
5. **先红后绿**：只认本票、对应步骤和仓库的同一单元；续开或返工前的轮次也算，看提交，不看轮次。核对提交顺序和实际测试命令：测试提交上 `expect=fail` 且退出码非零，后续实现提交上同一命令 `expect=pass` 且退出码为 0。单元提交可能只在 worktree 里跑过，证据按那个提交查。
   `run check` 不查红绿记录；须用 `run evidence --head` 按上述提交逐条核实，不要求实现头上再跑红。证据缺失、与提交不符或无法核实都退回 build。
6. 不替步骤补产物，不手工合并，不改写已有提交历史，不读凭据。
7. **审过才能合**：进 sync 前，本票的每个改动都要被 review 按提交审过一次，单元审或正式轮都算。sync 带进来的目标分支提交和冲突解决不回 review，由 verify 在最终 head 上验证。

## 返工与停票

- 「返工」= 把票退回到它已经走过的一步（`pf run decide --rework <步>`）。守卫层计数，超过 `max_rework` 直接停票等用户。用户放行后用 `--rework <步> --per-owner <消息号>`，不再停第二次。
- merge 报 `base-moved`、等必要检查超时、sync 冲突后的续开、偶发重跑、脚本 `station_restart` 重派：不算返工，用 `--next`。
- 步骤会话没交接就结束（崩溃、超时、模型不可用）：同一原因续开一次（`--resume`）；脚本自身出错（带 `cause`）重派一次；第二次还这样就问用户。build 因 review 没起来而停下的不算，按「build 与 review 怎么配合」办。
