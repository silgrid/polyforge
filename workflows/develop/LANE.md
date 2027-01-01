---
lane: develop
format: 1
summary: 默认开发车道：build ⇄ review → sync → verify（脚本，没过才派 diagnose）→ publish → merge，启动智能体收尾；每张票自己合入默认分支。
max_rework: 2
params:
  audit: "on"
done: [{handoff: verdict}, {file: artifacts/verify/report.md}, {evidence: plan-light}]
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
    budget: 150m
    actions: [checks]
    owes:
      - file: artifacts/verify/report.md
      - evidence: plan-light
  - id: diagnose
    run: session
    brief: steps/diagnose.md
    back: [build]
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
每一步开始前，用 `pf run check <票> <上一步>` 核对产物与证据（diagnose 补跑后见下文）。缺什么就退回去补，不要自己补。

## build 与 review 怎么配合

- 有多单元执行表时，build 每做完一个单元发信给 review，review 审完直接回信；启动智能体不转发、不审代码。单单元或无执行表不发送审信，等 review 正式轮一次审完。
- 单元审往来不算返工，也不算结论；结论只认 review 正式轮的 `verdict`。review 整张票只用一个会话，派发总带 `--resume`。
- 收到 `member.failed`：发信告诉 build 哪步没起来和原因，由它重发或标为没审过；build 已停就带 `--resume` 续开并写进 `--context`。不停票，没审过的单元在正式轮补审。

## 步骤

### build（会话）
- 首次不带 `--resume`；退回时 `pf agent start --role step <票> build --resume --context '<退回原因，指向证据或阻断项编号>'`。
- 交接后跑 `pf run check <票> build`，按 `units.json` 用 `pf run evidence <票> --head <提交>` 查 `unit-red`/`unit-green`（只改文档的单元不要求红绿，核对校验证据号；无执行表的文档票 `units.json` 为 `[]`）。
- 交接 `done` 且当前 head 有 `fast` exit=0 即进 review；有没审过的单元把名单写进 review 的 `--context`。交接 `ask`：票里有答案就代答并续开，没有就停票问人。

### review（会话，整张票同一个）
- 派 `pf agent start --role step <票> review --resume`。交接后 `pf run check <票> review`，读 `verdict`：`merge` → sync；`redo` → `--rework build`，附阻断项编号续开 build，修完再续开 review 复审。

### sync（工具）
- 先用 `pf agent list --wi <票>` 确认没有步骤还在回复（工具启动会停掉它们）。
- `pf run sync <票>` 拿落地锁并同步：`waiting` 是在排队，收轮等 `landing.granted`；`ff`/`merged` → verify；有冲突开 sync 会话解决，交接后 `pf run sync <票> --continue`，被拒就 `--resume` 续开并附原因。

### verify（脚本）
- sync 后派 `pf agent start --role step <票> verify`（不带模型）。
- `tool.done` 醒来后看交接状态与 `cause`：
  - `done`：`pf run check <票> verify` 确认报告和当前 head 的 `plan-light` 齐全 → publish。
  - `fail` 且**无 `cause`**（脚本跑完、有红灯，交接带失败名单与证据号）：直接派 `diagnose`（`--next diagnose`），不重跑。
  - `fail` 且**有 `cause`**（`script_error`、超时、检查跑不起来等脚本自身出错）：重派一次 `verify`；第二次仍出错，停票问用户。
  - `station_restart` 中断（无交接）：重派 `verify`。

### diagnose（会话）
- 只在 `verify` 交 `fail`（无 `cause`）时派，`--context` 带失败名单与证据号。
- 交接后按结果决定：
  - `fail`（归因到本票改动）→ `--rework build`，附原因与证据号续开 build；修完重过 review、sync、verify。
  - `ask`（早就红并已基线复现，或归因不清）→ 停票问用户，附证据号与选项。
  - `done`（在同一 head 上用原标签 `plan-light` 补跑失败检查转绿并更新 `artifacts/verify/report.md`）：`pf run check <票> verify` 只看 `verify` 最后一轮，不计 `diagnose` 补跑；改为用 `pf run evidence <票> --label plan-light` 核对当前 head 上每条计划命令的最后一次记录均为 exit 0（`merge` 与 `--done` 认全票 `plan-light` 记录，不必重跑整轮 `verify`），确认后直接进 publish。

### publish（工具）
- `pf run publish <票>` 推分支并开/更新 PR；扫到密钥形状被拒 → 退回 build。声明 `owner-review:` 时列出产物与 PR 停票等确认，确认后回 sync 重新拿锁，提交未变直接合并。

### merge（工具）
- 合并前确认 head 未变，核对 `verify`（或 `diagnose` 补跑后的 `plan-light`）记录。工具自己查 `done` 三项和每个待合提交的验证证明；缺项补齐再跑，补不上且用户已正式放行就带 `--heads` 与 `--per-owner <消息号>`，否则先问。
- `pf run merge <票> --heads '{"<仓名>":"<已验证完整提交号>"}'`：自动等目标分支必要检查（多仓合计最多 90 秒）。`base-moved` → 回 sync（不算返工）；超时或断网直接重试 merge；必要检查失败不重试，按车道返工或问人。
- `merge.by = "human"`：`waiting` 时停票请用户用 Create a merge commit 合入（拒绝 Rebase/Squash，合并提交第二父提交须为已验证 head），回复后再跑一次；PR 被关或内容不符 → 问用户。跳过 merge 时 publish 后直接收尾，结果为 `published`。

## 收尾

merge（或跳过合并时的 publish）成功后按手册「收尾」做，不派会话。`artifacts/wrap.md` 另写各单元提交与审过人、最终合入提交、review 结论与 verify 证据号；review 记下未拦的问题逐条进 `wrap.json` 的 `followups`。

## 何时问人

（`pf run decide <票> --park --question '<一句话问题>'`，停票与提问一步完成）

- 红灯归因不清或基线已复现早就红；脚本自身连续两次出错；
- 要跳过、删除、放宽测试或检查；验收或「已定」不够判断；
- 返工到上限（守卫层停票，写清卡点）；人工合并 PR 被关或内容不符。

## 硬底线

（`pf run decide` 的 `--why` 点名依据的证据号）

1. **只合并验证过的 head**：`fast`、`plan-light` 必须落在各自当前 head；head 变了回 sync。
2. **红灯只有用户能放行**：带 `--per-owner <用户消息号>`，且原话针对这些红。
3. **早就红**：须在目标基线用同命令复现相同失败并留证据号，否则算本票的红。
4. **先红后绿**：按 `units.json` 逐单元用 `run evidence --head` 核对测试提交（`expect=fail` 非零）与后续实现提交（`expect=pass` 退出码 0）；不符或缺失退回 build。
5. 不替步骤补产物，不手工合并，不改写提交历史，不读凭据。
6. **审过才能合**：进 sync 前本票改动均须经 review（单元审或正式轮）；sync 引入的目标提交与冲突解决由 verify 验证。

## 返工与停票

- 退回已走过的步骤用 `--rework`；超过 `max_rework` 停票，用户放行后带 `--per-owner` 不再停第二次。
- `base-moved`、等必要检查超时、sync 冲突续开、脚本 `station_restart` 重派：不算返工，用 `--next`。
- 会话无交接结束（崩溃、超时、模型不可用）同一原因续开一次（`--resume`）；脚本自身出错（带 `cause`）重派一次；第二次仍失败问用户。build 因 review 未起而停按「build 与 review 怎么配合」办。
