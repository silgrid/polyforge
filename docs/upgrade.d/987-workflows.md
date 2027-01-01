## v0.3.0, 内置工作流精简为 develop，移除 epic、integrate、release (polyforge#987)

**有什么变化。**

- 内置工作流只保留 `develop`，移除 `epic`、`integrate`、`release` 三个内置工作流；需要类似流程时可自行编写自定义工作流，或从共用 AIHub 安装。
- 老主机升级时，启动前会先把 `<custom-workflows>/_versions/lanes.json` 备份一份为 `lanes.json.bak`（已有备份不再覆盖）。此前改过且正在使用的 `epic`、`integrate`、`release` 自动保留为自定义工作流；未改过、或改过又换回官方版本的记录会清理（历史留在备份和内容库里）。未保存的编辑草稿：未改动的自动清理；改动过的，若原工作流留作自定义则继续作为它的编辑草稿，若原工作流已清理则转为新建草稿，避免保存时报重名。退回旧版仍可启动。
- 正在跑的旧工单继续使用开跑时冻结的版本，不受影响；绑着已去掉的工作流、尚未开跑的工单，在工单页详情和队列卡片中直接提示「这个工作流已经去掉，到会话里换一个」，并给出「在会话里聊」入口，可用 `pf file edit <票> --bundle <工作流>` 改绑。
- 工单页类型筛选去掉「集成」「发布」和按名字判 Epic 的规则：有子票显示「Epic」，无工作流显示「登记」，会话直接做显示「会话直接做」，其余历史票均显示为「普通」，不再冒出英文工作流名。
- 项目设置里的默认工作流（`default_workflow`）若仍指向本机不存在的工作流，`pf doctor` 的 `workspace yaml` 项会给出警告。
- `pf run known-red` 的参数格式说明移入 `pf help workflow-format`；拆票说明改为通用的拆成子票流程。

**升级要做的事。** 只升级主机，电脑与手机应用不用更新。若有项目的 `default_workflow` 或尚未开跑的工单仍绑着 `epic`、`integrate`、`release`，按 `pf doctor` 或工单页提示改换工作流即可。
