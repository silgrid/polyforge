## v0.3.0, 台账验收状态、回退附言与管家模型链 (polyforge#604)

台账新增「待验收」状态：`pf run decide <wi> --expect STEP@ROUND --why TEXT --accept` 只能在 `awaiting` 为 `butler` 时执行，执行后 run 进入 `awaiting: "acceptance"`；该状态下只允许 `--done`、`--rework`、`--park`、`--fail`，`--next`、`--accept` 和步骤、工具启动都会被拒绝。`rework` 新增 `--note TEXT`（只能配 `--rework`）：run 仍为 `active` 时，退回和 note 信是同一操作，note 投到管家逻辑信箱；验收退回也是一次 `rework`，与普通返工共用 `max_rework`，超限后 run 转为 `needs_owner` 且不再发 note 信，改发一张开头为「验收退回超出返工上限：」的 owner 问题卡。决定事件现在带 `awaiting` 字段。

`pf run wrap <wi>` 认交接的规则改为：取最后一次 `status: done` 的交接，只要台账里在该次 `step.handed_off` 之后没有再出现 `step.started`，就算已交接，不再比较轮次；因此 owner 先 `--done` 再 wrap、待验收时 wrap、以及 `done` 之后 wrap 都能取到结论和 `wrapMemory`，没有 `artifacts/wrap.md` 的车道也不会再报缺摘要。

项目设置 `butler` 下新增 `butler.project.models` 和 `butler.ticket.models` 两条模型链（只接受 `models` 候选列表）。回退顺序：票管家为 `butler.ticket.models` → `butler.project.models` → 项目 `models` → `host.default_models` → Pi；项目管家为 `butler.project.models` → 项目 `models` → `host.default_models` → Pi。显式空链不再回退下一链，最终落到 Pi 默认模型。项目管家的会话或模型链变化才会重启项目管家行，仅改票管家链不会重启。
