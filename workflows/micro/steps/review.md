# Review：独立复核文字、边界和证据计划

读票原文和已定、`handoff.md`、各仓规则与 `artifacts/fix/evidence.json`。独立确定目标基线，逐仓看全部差异，不能只看上一步列的路径。复审先逐项回答原发现。

- 每一处改动是否都是基线 `micro_path` 内的文档文字？检查移动前后路径，不允许改 AGENTS.md、CLAUDE.md、配置、测试、生成物或行为。
- 每条验收是否满足，链接、示例、译文、相关页面和实际行为是否一致？有无违反已定或仓规、削弱原有保证？不以个人文风偏好阻断。
- 逐仓比较 `pf step plan --tier fast --repo <仓>` 与基线全部 `micro_check`，计划必须命令、顺序、仓和目录都相符，且在最终提交上有通过记录。疑点用 `pf step run --label micro-review -- <命令>` 举证，重活加 `--heavy`。

写 `artifacts/review.md`：逐仓提交、验收结论、范围、命令和证据号。阻断项逐条编号，列路径、事实、预期和修正范围。用 `pf step handoff --status done --body @文件` 交接；不通过用 `fail`，需要换车道用 `ask`。不改文件或替 fix 补计划。
