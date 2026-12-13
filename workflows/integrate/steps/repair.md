# Repair：只修能归因的测试或文档

读 `handoff.md`、仓规和 `artifacts/integrate/repair.json`。核对每条新红的责任落地、基线、日志、复现命令和可写路径。逐仓使用 `claim.json` 中 `lane.repos` 指定的本票 `branch`，核对 `target` 是本批目标。首次修补须从门禁实际验证的固定提交开始；上次评审退回的同一批修补接着原分支做，不重置。未修仓保持在固定提交。若分支、起点或已有改动不符，按拒修交回。

若任一项需要改变产品、配置、生成物、审计策略或测试保证，不交付部分修补。写 `artifacts/integrate/repair-refused.json` 说明依据，交还门禁按红灯建票。不动已落地内容，不改别步的证据。

逐项用 `pf step run --heavy --label repair-red --unit <项> --expect fail -- <原命令>` 核对原故障。只修过时预期、测试或文档，提交后用相同命令和 `--label repair-green --expect pass` 复验。核对实际退出和日志，不扩大范围。写 `artifacts/integrate/repair-plan.json`，关联本次修复清单、各仓分支、起点、head、责任票和证据号。

用 `pf step handoff --status done --body @文件` 交接全部已修项；拒修或失败用 `fail`，说明交回项和现场。不要推送、合并、回滚或问人。
