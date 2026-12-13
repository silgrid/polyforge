# Wrap：把已经发生的结果交给管家收尾

读 `handoff.md`、最新评审与交付产物、仓库规则及上次未完成的收尾。逐项核对验收、决定和证据；分清已合入、只发布 PR、批次红、已发布但未部署等实际结果，不重做交付。

1. `pf step note list` 查未结记录；用 `pf step note mark <id> --as handled --reason '<依据>'` 标注已处理项。留待跟进用 `follow-up`，确实无需行动用 `dropped`，都要给依据。仍需人决定的项列出选择和后果。
2. 核对 `pf step followup list --mine` 和 `pf step followup list --state unclaimed`。先读已有的 `artifacts/wrap/wrap.json`，文件不存在时从空对象开始。将跟进项去重合并到顶层 `followups` 数组（无项填空数组），原样保留 `integration_batch`、`rehearsal` 等已有字段再写回。每条写单行 title 和说明问题、证据、预期的 body；有依据时带 area、severity、来源 note。已报过的不换措辞重报；同类问题再现用 `recurs` 指向已有条目，交收尾工具处理第二次出现的检查票。不要自己重复建票。
3. 写 `artifacts/wrap.md`：结论在前，列各仓提交与目标、验收或门禁结果、关键决定与原因、证据号、产物路径、遗留及可复用经验。不含凭据。重入时先核实哪些写入已成功，再补缺项。

用 `pf step handoff --status done --body @文件` 交代结论和两个文件路径。证据矛盾或写入失败用 `fail`，须裁定用 `ask`。仅由管家执行 `pf run wrap <票>` 一次，将已有记录和收尾报告一并写入 Hub。以工具结果确认登记。
