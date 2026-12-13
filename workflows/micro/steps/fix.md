# Fix：只做声明范围内的文字改动

先看票的验收与已定、`handoff.md`、各仓规则和上次退回项。用 `pf step recall --any '<关键词>'` 查相关经验。目标是票要求的文字效果，不改变产品行为。

1. 逐仓核准目标分支和差异基线，从基线读 `.polyforge/verify-scope.conf`。只改 `micro_path` 明确允许的文档文本。不能改 AGENTS.md、CLAUDE.md、声明本身、代码、配置、生成物、测试或断言。新增、删除、改名两端也要检查；无声明就没有允许范围。
2. 只在任务仓修改并提交。若缩小改动仍满足全部验收，说明理由；否则交接 `ask` 请改走 develop，不要自行扩范围或加测试。
3. 各改动仓以 `pf step plan --tier fast --repo <仓>` 的命令为先，再按基线声明顺序追加全部 `micro_check`。将逐仓完整计划写到 `artifacts/fix/evidence.json`，列仓、基线、cwd 和原 argv，保留命令边界。不要替换检查。
4. 按计划 cwd 逐条 `pf step run --label micro-fix --expect pass -- <原 argv>`，重活加 `--heavy`。首个失败即停，在范围内修正文后重新提交并检查。没有可执行证据就明确报告，不拿空计划当绿。

用 `pf step handoff --status done --body @文件` 逐条回应验收和退回项，列提交、范围、证据计划与证据号；失败用 `fail`。需人工过目的材料写 `owner-review: <路径> — <说明>`。不推送。
