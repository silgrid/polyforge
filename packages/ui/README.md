# Polyforge 页面组件

桌面壳负责路由、登录和窗口桥。组件通过 `@polyforge/ui` 的显式子路径使用。依赖方向见 `.polyforge/arch.tsv`。`kit/requests` 不依赖 DOM，供主机测试也会导入的桌面传输使用，页面的 HTTP 传输（page-transport：登录 Cookie、一次续登、每请求时限与请求链路）也在其中，线上调用的类型方法在 `@polyforge/contract`（wire/client 的 PageClient，路径全部由它的 ops 展开）；`kit/browser`、`kit/components`、`kit/theme` 和 `kit/state` 分别提供页面工具、控件、主题及共享页面状态，页面的 SSE 事件流与其重连（page-stream）在 `kit/browser`。不要在主进程中加载 React 视图。

- `session` 是记录行；`session/pane` 的交互会话保留流式消息、工具合并、子代理组和输入队列，`session/account` 是 Harness 的账户块（状态、登录、退出，按主机返回的链接、设备码和要不要输入显示；已登录时（用密钥又没有余额的除外）在下面列出额度、更新时间和自动刷新的间隔，`HarnessQuota.tsx`），`session/connection` 是工作台连接（会话 watch、终端频道、topic 订阅），`session/list` 是会话列表状态（轮询、新建、删除、归档、fork 尝试）。`execution` 从步骤会话读取同一记录页，按 `before` 向前翻页。`RunPane` 接受守卫运行状态与台账，取数由装配传入。
- `host` 是主机页：调试面板、主机资源曲线、健康检查、Git 与 GitHub、帮助与反馈和 OOM 提示；页面接线（连接栏、事件流）与桌面应用桥由装配经 props 注入。`host/debug` 为调试面板的懒加载入口，主机页也取 `@polyforge/ui/host` 的提交身份客户端。
- `settings` 的主机、连接编辑器以分段快照和保存回调工作，界面页（外观、使用偏好、终端，Mac 应用的更新频道由装配注入）也在其中；跨领域的设置视图契约与 Harness 安装状态机随 `kit/settings` 与 `kit` 提供。`kit/settings/layout.tsx` 提供设置页共用的卡片行版式（`PageBody`、`SettingsSection`、`SettingsCard`、`SettingRow`、`SettingBlock`、`HelpTip`、`Advanced`，含「?」说明与折叠「高级」），`kit/settings/ui.tsx` 保留 `PageHead`、`PageTabs`、`DangerZone`、`ReadState` 等页面件；旧的 `Row`、`Help`、`LearnMore` 已删除，`kit/settings/inline.tsx` 的原地编辑与 `Field`（对话框在用）保留。`settings/models` 包含模型及连接管理，`settings/capacity` 是「此主机」页的运行容量段（其主机配置编辑器由装配传入）。密钥列表只消费元数据。
- `hub` 是 AIHub 的连接、项目、用户页面与取数（内置 AIHub 在内；桌面两栏菜单样式由设置外壳组装，页面共用 `kit/settings/layout.tsx` 的卡片行）；SSH 桥的版本段、butler 面板、配置编辑器段与工作空间页签由装配注入。`workspace` 通过注入的目录读取函数在桌面选择路径，工作空间页与工作空间编辑器也在其中，工作空间索引的读取与重试（workspace-read）也在其中。
- `files`、`memory` 为懒加载入口；`files/shell` 的终端面板与端口预览由桌面壳静态挂载，xterm 仍按需分块。`workitem` 提供正文、评论和运行记录，`messaging` 提供团队消息。工单正文、聊天消息和 AI 之间的信都用 `kit/FoldedMarkdown.tsx` 显示：长的先显示开头，「展开全文」看其余。待发送的附件列表（`kit/AttachmentList.tsx`）和图片的粘贴、读取、数量与大小检查（`kit/image-attachments.ts`）由会话输入框和聊天共用。
- `packages/contract/bridge-vectors.json` 是本地页面桥调用样例；无返回值的结果写作 `null`。不修改在用的桌面预加载桥或手机应用。

页面访问主机 API 时，`kit/requests` 的 `pageFetch` 用 `@polyforge/contract` 的 `OPS`、`decode` 和 `client` 展开 HTTP 操作，保留原查询顺序、超时、请求 ID 和流式响应。网页预览的第三方内容不属于主机 API。`TopicContext` 由桌面入口提供；`LiveRun` 和运行数沿单页流订阅。桌面页面按当前项目取 `LaneClient`，右侧栏按 `run.lane.header` 展示本次执行；`step.started.session` 由装配以 `SessionPanel` 记录模式按会话 id 打开（无输入框、模型或权限控件），运行中实时观看、结束后退回历史，连接层只放行历史、状态与观看。`sceneRequest` 用页面登录态发送契约客户端展开的 HTTP 请求。`LaneGraph`（工作流页和项目设置使用的流程图，不显示模型链）、`diffContent`、`pendingSave` 与版本号映射（`latestVersionRows`、`versionKeyLabel`）的应用出口为 `@polyforge/ui`。

`npm run test:unit -w packages/ui` 检查行和编辑器；`npm run test:browser` 测真实桌面壳、隔离夹具与本包的独立页面（`apps/desktop/test/` 的 `settings-kit-layout.spec.ts` 测卡片行/「?」/高级共用件，另有 `config-page.spec.ts`、`operations.spec.ts`、`topic.spec.ts`、`workflow-graph.spec.ts`）。
