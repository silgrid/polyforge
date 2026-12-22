# Close：复核批次记录

读 `handoff.md`、`artifacts/integrate/` 的收集、落地、门禁结论与处置记录。核对各仓实际提交、门禁证据、绿标记及修补结果；用 `pf step hub get <票>` 查建票与已知红登记是否齐全。

在 `artifacts/wrap/wrap.json` 顶层写入本批实际的 `integration_batch` 对象：目标分支 `branch`、起止边界、`main`（仓名到实际验证的完整提交号）、`landings` 和修补记录、`result`（green / red / empty）、布尔值 `new_red`、偶发史、责任落地、修复票和关闭时间 `closed_at`。
报绿须有非空 `main`，每仓对应提交均有 `green/<八位日期>-<序号>` 标记。未判定或绿标记缺失不能报绿。只有已知红时也保持 red 并明确没有新红。空批次不充当发布对象。

用 `pf step handoff --status done --body @文件` 给出结论、证据号、记录路径和后续票。下一步由票管家收尾，按手册「收尾」一节保留该记录并调用 `pf run wrap <票>` 一次写入 Hub。记录或登记不全用 `fail`，说明缺项。红批次照实收尾，不回滚、不问人、不阻止后续落地。
