---
lane: release
format: 1
summary: 从默认分支最新绿批次发版、独立核验、按项目约定部署。
acceptance: none
steps:
  - id: release
    run: session
    brief: steps/release.md
    hub: {verbs: [get, list]}
    budget: 135m
    owes: [{evidence: release}]
  - id: verify
    metric: verification
    run: session
    brief: steps/verify.md
    budget: 30m
    owes: [{evidence: release-verify}]
  - id: deploy
    run: session
    brief: steps/deploy.md
    budget: 60m
  - id: wrap
    run: session
    brief: _shared/steps/wrap.md
    budget: 20m
    owes: [{file: artifacts/wrap.md}]
---
# release

## 目标
发出并核验同一组确定的产物，按项目发布和部署规程执行。

## 正常路径
release → verify → deploy → wrap。没有部署规程则跳过 deploy。

## 步骤
先用 `pf run release-object --project <项目>` 确定批次和固定提交，核实 `ok`、分支、`batch`、整组 `main` 和已知红判定，通过 `pf agent start --role step <票> release --context '<批次、固定提交和已知红判定>'` 交给 release。release 先检查部署规程是否提供 `.polyforge/deploy.sh --preflight`（可选）。提供时必须在核对已有版本和发布前通过预检。随后按仓库规程发版并留 release 证据。verify 独立核对已发布版本和产物，留 release-verify 证据。deploy 只部署已核验版本；wrap 汇总版本、批次、核验与部署结果，交 `pf run wrap`。

## 何时问人
批次不绿、已知红未获明确放行、目标不清或远端产物与预期不同即停票问 owner。

## 硬底线
只发工具判定可发的最新批次，绝不回退挑旧绿或取浮动分支。仅因已知红而红的批次须 `new_red: false` 且逐项已解决或有仍有效的明确放行；不能仅凭没有新增红发版。共享 AIHub 必须先于 Bundle 发布；内置 AIHub 随 Bundle。不打印凭据，不覆盖已发版本。

## 返工与停票
任何一步失败保留证据并停下；恢复先核对已有产物、批次和部署进度，不重复产生发布副作用，核验未过不部署。
