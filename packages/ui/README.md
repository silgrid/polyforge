# Polyforge 页面组件

桌面壳负责路由、登录和窗口桥。组件通过 `@polyforge/ui` 的显式子路径使用。依赖方向见 `.polyforge/arch.tsv`。`kit/requests` 不依赖 DOM，供主机测试也会导入的桌面传输使用；`kit/browser`、`kit/components`、`kit/theme` 和 `kit/state` 分别提供页面工具、控件、主题及共享页面状态。不要在主进程中加载 React 视图。

- `session` 是记录行；`session/pane` 的交互会话保留流式消息、工具合并、子代理组和输入队列。`execution` 从步骤会话读取同一记录页，按 `before` 向前翻页。`RunPane` 接受守卫运行状态与台账；`ButlerPanel` 按连接和项目分组，`OwnerCards` 只呈现未读消息，回复传选项 id 或用户原文。取数、确认和管家会话由装配传入。
- `settings` 的主机、连接、工作空间编辑器以分段快照和保存回调工作，项目沿用工作空间版本。`settings/models` 包含用户、项目、模型及连接管理。密钥列表只消费元数据。`workspace` 通过注入的目录读取函数在桌面选择路径。
- `files`、`memory` 为懒加载入口。`workitem` 提供正文、评论和运行记录，`messaging` 提供团队消息。
- `host`、`hub` 的本地列表只需宿主传入地址列表与 `Bridge.shell`，不依赖桌面运行时。`packages/contract/bridge-vectors.json` 是本地页面桥调用样例；无返回值的结果写作 `null`。不修改在用的桌面预加载桥或手机应用。

页面访问主机 API 时，`kit/requests` 的 `pageFetch` 用 `@polyforge/contract` 的 `OPS`、`decode` 和 `client` 展开 HTTP 操作，保留原查询顺序、超时、请求 ID 和流式响应。网页预览的第三方内容不属于主机 API。`TopicContext` 由桌面入口提供；`LiveRun`、步骤记录、`ProjectButlers`、`ButlerConversation`、`ProjectFeed` 和运行数沿单页流订阅。桌面页面按当前项目取 `LaneClient`，右侧栏按 `run.lane.header` 展示本次执行，按 `step.started.session` 读取历史。`sceneRequest` 用页面登录态发送契约客户端展开的 HTTP 请求；管家使用 `ownerInbox.list/ack` 收取和答复消息。`WorkflowEditor` 与 `LaneGraph` 的应用出口为 `@polyforge/ui`。

`npm run test:unit -w packages/ui` 检查行和编辑器；`playwright test packages/ui/test` 测独立页面，`npm run test:browser` 测真实桌面壳与隔离夹具。
