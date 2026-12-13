# Close：复核批次记录

读 `handoff.md`、`artifacts/integrate/` 的收集、落地、门禁结论与处置记录。核对各仓实际提交、门禁证据、绿标记及修补结果；用 `pf step hub get <票>` 查建票与已知红登记是否齐全。

整理 `integration_batch` 交管家登记：目标分支、起止边界、实际验证的各仓 `main` 提交、落地和修补记录、green / red / empty、`new_red`、偶发史、责任落地、修复票和关闭时间。未判定或绿标记缺失不能报绿。只有已知红时也保持 red 并明确没有新红。空批次不充当发布对象。

用 `pf step handoff --status done --body @文件` 给出结论、证据号、待登记记录和后续票。登记不全用 `fail`，说明缺项。红批次照实收尾，不回滚、不问人、不阻止后续落地。
