# Polyforge Client v0.3.0

Electron 安装包提供窗口和工作站地址选择，将地址保存在本机。工作站在 `/app/` 提供 React 界面，界面和 Pi Web 的 API 共用一个 HTTPS 源。工作站更新界面后，在 Electron 内按 `⌘R`（Linux 按 `Ctrl+R`）刷新即可。

界面状态（主题、使用偏好、窗格与标签、侧栏宽度与开合、侧栏会话过滤、文件树展开、数据视图的工作空间、能力档建议和 AIHub 主题）保存在工作站的 `/api/client-state`，登录后载入，改动后自动保存；浏览器存储不保存这些状态，所以 Mac 版的内存会话在应用重启后也能恢复。登录前界面使用默认值。

主题默认「跟随系统」（按系统的浅色／深色并随之切换），设置 → 常规可改为浅色或深色，顶栏的主题按钮切换当前显示的主题并保存为该选择。界面框架（侧栏、顶栏、标签、按钮、菜单、设置导航、弹窗头尾）不参与文字选择，`⌘A`／`Ctrl+A` 只选中消息、代码、工具输出、预览和记忆、工单正文；按钮与菜单项用默认箭头光标，只有链接显示手形。新 Mac 应用在 preload 提供 `window.polyforgeClient.windowChrome = { titleBar: 'inset', trafficLights: { width } }` 时，界面在 `<html>` 上标 `data-titlebar="inset"`：顶栏可拖动窗口（其中的控件和弹层仍可点击），窗口左上角为红绿灯留出 `width` 宽的空位（全屏时红绿灯隐藏，空位随之取消，按 `onFullScreenChange` 跟随）；旧应用与浏览器没有这个字段，界面不变。客户端应用提供 `setThemeSource` 时，界面在载入已保存的主题后及每次更改时把主题选择（system／light／dark）告诉它，用于窗口底色与下次启动。

## 构建与验证

```sh
npm ci --include=dev
npm exec -- playwright install chromium --only-shell
npm test
npm run build:web
npm run package:linux
xvfb-run -a npm run test:desktop
```

`npm test` 包含类型检查、协议单元测试和 Playwright 同源测试。`npm run build:web` 生成工作站发布目录 `out/web/`。`npm run package:linux` 在 `release/` 生成 `polyforge-client_0.3.0_amd64.deb`。桌面冒烟测试需要 OpenSSL、GTK 及 Electron 运行库，使用本地 HTTPS 测试服务验证桌面加载和刷新。`out/web/` 由 Bundle 打包器放进工作站 Bundle 的 `web/`（见 [Bundle 说明](../workstation/bundle/README.md)），工作站安装见 [安装说明](../workstation/README.md)。

验证旧 Pi Web 的真实路由需要 Node 24、OpenSSL 以及单独的可写测试副本。在本目录执行：

```sh
mkdir -p .cache/legacy
cp -a ../../pi-web/. .cache/legacy/
npm --prefix .cache/legacy ci --include=dev
npm run test:legacy
```

本地集成测试通过 HTTPS 代理访问旧 Pi Web，在隔离目录中运行真实的 Pi SDK 和 Claude 会话适配器。Pi 使用回环 OpenAI 兼容模型端点，Claude 使用旧 Pi Web 自带的 stream-json CLI fixture。测试无需模型账户或远端工作站。

### macOS Apple Silicon（macOS 13+）

在 `client/` 用 Node.js 22.12+ 构建本地测试 ZIP。在 Mac 上执行 `npm ci --include=dev` 和 `npm run package:mac`。打包脚本在 `.cache/` 中生成 ARM64 bundle，完成 ad-hoc 签名后再归档，输出 `release/polyforge-client_0.3.0_mac_arm64-adhoc.zip` 和对应的 blockmap。任一输出已存在时打包会退出。需要重建时，请使用单独的构建副本。

Linux x86_64 上先下载并校验上游 `rcodesign`，再执行同一打包命令：

```sh
mkdir -p .cache/rcodesign
asset=apple-codesign-0.29.0-x86_64-unknown-linux-musl
base=https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/0.29.0
(
  cd .cache/rcodesign &&
  curl -fsSL "$base/$asset.tar.gz" -o "$asset.tar.gz" &&
  printf '%s  %s\n' dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 "$asset.tar.gz" | sha256sum -c - &&
  tar -xzf "$asset.tar.gz"
) &&
npm ci --include=dev &&
RCODESIGN="$PWD/.cache/rcodesign/$asset/rcodesign" npm run package:mac
```

#### 独立客户端更新

正式渠道在 macOS 上构建。用 `security find-identity -v -p codesigning` 找到 `Developer ID Application` 身份，在发布 CI 中为该渠道固定同一个 40 位证书 SHA-1 指纹。`PF_CLIENT_SIGN_IDENTITY` 选择该身份并输出 `-signed.zip` 和对应的 blockmap。`PF_CLIENT_UPDATE_FEED_URL` 可选，设置后会将 `{ "feedUrl": "https://…/releases.json" }` 写入 `Contents/Resources/client-update.json`，随 app 一起签名。ad-hoc 构建会拒绝配置更新 feed。

```sh
npm ci --include=dev
export PF_CLIENT_SIGN_IDENTITY='<40 位 Developer ID Application 证书指纹>'
export PF_CLIENT_UPDATE_FEED_URL='https://updates.example.com/client/mac/arm64/releases.json'
# 如需公证，设置预先存入钥匙串的 notarytool profile。
# export APPLE_KEYCHAIN_PROFILE='polyforge-client-notary'
npm run package:mac -- --preflight
npm run package:mac
```

预检验证配置、可用签名身份和输出路径。设置 `APPLE_KEYCHAIN_PROFILE` 后脚本等待 Apple 公证通过并装订 app，可选用 `APPLE_KEYCHAIN` 指定 profile 所在的钥匙串。脚本会从最终 ZIP 解包并验证签名及证书，启用公证时也验证装订票据。

用配置了该频道 feed 的正式 ZIP 生成单版本 Squirrel.Mac 静态频道。生成器从文件名读取版本，检查 HTTPS 下载路径并输出 JSON，可在 Linux 上运行。格式见 [Squirrel.Mac 官方示例](https://github.com/Squirrel/Squirrel.Mac#update-file-json-format)。

```sh
zip=polyforge-client_0.3.0_mac_arm64-signed.zip
node scripts/client-releases.mjs "release/$zip" "https://updates.example.com/client/mac/arm64/$zip" > release/releases.json
```

每次更新递增 `package.json` 中的客户端版本。正式发布时先放置版本化 ZIP，再替换 `releases.json`。标准版与 Kiri 打包变体使用不同的频道 URL，以便原位更新保留已安装的变体。

#### 打包内置 Kiri 的本机工作站（macOS 14+）

把 `PF_KIRI_SEED_DIR` 设为含 `seed.tar` 和 `seed-manifest.json` 的目录，把 `PF_KIRI_RUNTIME_ARCHIVE` 指向 Kiri 官方 `Kiri-0.3.0-arm64.tar.gz`，然后运行 `npm run package:mac`。脚本校验 Kiri 归档的固定 SHA-256，保留其上游签名，并输出一个 `polyforge-client_0.3.0_mac_arm64-kiri-bundled-adhoc.zip`。Linux 构建时同样需要设置 `RCODESIGN`。

#### 验收已交付的测试包

在 Apple Silicon Mac 上下载本轮交付的 `polyforge-client_0.3.0_mac_arm64-adhoc.zip`。在 `client/` 运行以下命令，按下载位置调整 `zip`，保留日志与退出码：

```sh
zip="$HOME/Downloads/polyforge-client_0.3.0_mac_arm64-adhoc.zip"
sha=b732fc030ac5bc0c524e1ef2f2d51e02827d52820f63a9ab6d389f53c26cb7ce
accept_exit=0
/bin/bash scripts/accept-mac.sh "$zip" "$sha" >mac-acceptance.log 2>&1 || accept_exit=$?
printf 'accept_exit=%s\n' "$accept_exit" >>mac-acceptance.log
```

脚本核对 SHA-256，在临时目录解包并记录严格签名检查和 Gatekeeper 评估。`codesign_exit=0` 表示签名完整。Gatekeeper 启用时，`spctl_exit=0` 表示本次评估通过。若输出 `rejected`，回传拒绝原因。其他评估错误也请回传原文。ad-hoc 测试包未经公证，Gatekeeper 可能拒绝。

SHA 和签名通过后，用 Finder 解压同一份已校验的下载件，再双击 `Polyforge.app`。若系统拦截，请回传提示原文。若窗口正常出现，请连接已授权且证书受信任的 HTTPS 工作站，打开已有测试会话，发送一条测试消息并确认收到一轮新输出。回传 `mac-acceptance.log`、启动结果和 HTTPS／会话结果，不附凭据。

## 会话能力

- 桌面启动器填写工作站的 HTTPS 源地址。工作站界面使用同源的 Pi Web Cookie 登录，同一桌面运行期间刷新会尝试恢复登录。
- 侧栏按工作空间分组。「工作空间」按登记顺序列出工作站根目录下登记的目录，显示名称和 Cell·项目（未配置时为「未配置项目」）；组内「+」在该目录新建会话，菜单可重命名、配置项目、重新初始化（再次运行 pf init）和移除（仍有 Cell 映射时拒绝，目录保留）。「普通对话」是在工作站根目录运行的会话。其余会话按目录列在「未初始化目录」，可「添加为工作空间」。「工作空间」标题旁的「+」打开「添加工作空间」：仿 Pi Web 的目录选择器浏览工作站根目录（路径栏可直接输入或回到上级，可显示隐藏目录），目录行标出「已是工作空间」「位于工作空间内」「包含工作空间」「只读」；在行内新建、重命名或删除普通文件夹（只能删空目录，工作空间及 pf 已映射的目录不能改动，工作站的拒绝原样显示），进入目标目录后点「添加此文件夹」登记，工作站随后运行 pf init，失败时显示 pf 原文并可重试；对话框下方列出已添加的工作空间，可改显示名称或移除，侧栏随即更新。新建会话只能在工作空间或普通对话：侧栏组内「+」、普通对话「+」和窗格的「新建会话」直接打开新标签（窗格按当前会话的工作空间，否则普通对话），默认 Pi。首条消息发出前可在输入框的 Harness 菜单改用另一 Harness：客户端在同一目录新建该 Harness 的会话，原位替换标签并带走草稿，再删除被换下的空会话（`DELETE /api/sessions/<id>`，工作站只删没有消息、未运行的会话）；删除失败不影响新会话，只以提示告知，被换下的会话仍列在侧栏。路由见 [工作站服务说明](../workstation/service/README.md) 的 Workspaces 段。
- 会话列表滚到顶部后继续下拉（触控板、鼠标滚轮或触屏）即刷新：顶部先露出细蓝线与「继续下拉刷新」，刷新时显示「正在刷新…」；键盘可用工作站菜单里的「刷新会话列表」。工作站一次返回全部会话（接口不分页），所以没有上拉加载。顶栏不再有「刷新会话」和「工作站设置」：工作站设置从工作站菜单的「工作站认证」（浏览器）或「编辑当前连接」（桌面）进入，未连接时从中央「设置工作站」进入。没有工作空间时，侧栏只显示「无工作空间，点 + 添加」。
- 工单、任务、记忆页的范围下拉在搜索框同一行。只登记了一个工作空间时只显示「Cell · 项目」下拉，有多个工作空间时再加工作空间下拉。尚未添加工作空间时，两页显示同一个空状态（图标、标题、说明），按钮「添加工作空间」直接打开添加对话框。
- 在本机工作站窗口里更新本地工作站时，工具栏下方显示当前阶段和细进度条。结束后用提示告知结果：回退或失败用错误样式，已取消只清掉进度。页面被更新刷新或重开后，会补显一次结果。这个窗口以外（浏览器或旧版客户端）没有这项显示。
- 设置 → 常规 → 使用偏好 → 侧栏：「隐藏规则」每行一个关键词，会话名称或首条消息包含它（不区分大小写）即不列出；「显示已过滤的会话」仍列出它们；「只显示最近 N 天」按会话最近活动时间（工作站报告的 `modified`；未报告的会话不隐藏；默认 15，0 为全部，范围 0–365）。打开、运行中或等待答复的会话始终列出，侧栏底部显示被隐藏的数量。
- 设置 → Polyforge 的「工作空间」页签（与「Cells」「Workflow」并列）为每个运行中或降级的 Cell 选择项目（候选来自 `pf projects list`；AIHub 不提供时手动填写），保存时工作站逐个校验项目、以 `--expect-hash` 写入 pf 映射并运行 pf init；未通过校验的项目标红且不写入，Cell 文件已变化时提示刷新后重试。pf 要求每个 Cell 至少映射一个目录：清空某 Cell 唯一工作空间的项目会被工作站拒绝，提示先给该 Cell 绑定其他工作空间或在 Cells 中移除它（默认 Cell 不能移除），并给出「打开 Cell X 设置」（切到「Cells」页签并选中该 Cell）。pf 有映射但未登记的目录可在此「登记」。Cell 详情的「更换 Token」在工作站已连接且 Cell 配置有效时出现：新 Token 只经 stdin 交给 `pf cell rotate-key`，由 AIHub 校验后写入，提交后输入框立即清空。非默认 Cell 的详情有「移除 Cell」：二次确认后由工作站运行 `pf cell remove`，Host 停止该 Cell、删除它的本机配置文件（含工作空间映射），状态目录保留；Cell 仍有工单、排队提交或运行中的任务时 pf 拒绝，原因原样显示；成功后回到 Cells 列表并刷新。
- 两种 Harness 共享 `/api/sessions`、会话详情与删除未用会话、`/api/agent/new` 的 `ensure_session`，以及单会话的 `prompt`、`abort`、`lease` 和 `events` 路由。Claude 运行操作要求 `/api/claude` 确认 `available: true`。未知 Harness 可查看历史。
- 打开空闲历史不会启动 Agent。发送前等待 SSE `connected`。断线后执行有界重连，恢复时检查 lease、重读历史，并读取仍在运行的会话快照。会话和草稿保持原位。超出重试预算后可点击「刷新历史」。发送回执丢失时，先刷新并核对历史，再决定是否手动重发。
- 客户端可回答工作站通过事件流提供的确认、选择、文本输入和编辑请求。过期请求无法再提交，回执未知时保留提示。工作站未向桌面提供的请求仍可在 Pi Web 查看。点击「停止」后等待工作站确认。若后台任务阻止停止，桌面会列出受影响的任务，可在 Pi Web 核对后强制停止。停止后会话显示「已暂停」，点「恢复」重新连接同一会话的运行时。
- 会话空闲时可在输入框工具栏选择工作站目录中的模型和 Effort，发送首条消息前也可配置。运行期间控件保留当前选择并禁用。模型按钮的提示写明运行时报告的模型和 Effort，权限按钮的名称写明已请求和当前生效的权限档，缺失值显示「未报告」。未选权限档时 Pi 和 Claude 都按原生默认运行：可直接运行终端命令（不逐条确认），并加载技能；按需确认、项目内授权、只读是可选的限制。已请求的档位不可用时，权限菜单提供「恢复原生默认权限」。
- 输入框旁的用量环显示工作站报告的上下文用量（百分比与「已用 / 上限」tokens）。空闲会话取自 lease，运行中随事件流更新；未报告时显示「用量未报告」。用户消息显示发送时间（如「11月25日 14:51」），排队的引导与后续消息逐条列出首行。
- 附件和记忆引用随草稿按会话保存：附件（每条最多 8 个、合计 20 MB）显示在输入框内，非图片文件先上传到 `.polyforge-attachments/`，发送时在正文后附 `@路径`；记忆页「引用到当前会话」把记忆作为可移除的引用附上，发送时以 `［引用记忆］标题` 块拼在消息末尾。
- Pi 可按游标加载更早的历史。Claude 在桌面显示最近历史，更早记录可在 Pi Web 查看。Pi 在收到首条消息前可能没有持久历史。真实模型验收需要已授权的工作站、有效模型凭据及可信 HTTPS。

## 工单栏

连接工作站后，点击「工单」查看当前工作站上的活动工单。打开工单可读所属 Cell、步骤状态和待答问题，并可修改下次派发设置（步骤启用、Harness、模型、Effort）。工单栏使用 Pi Web 的 `/api/polyforge/cards`（工单列表）、`/api/polyforge/watch`、`/api/polyforge/answer` 和 `/api/polyforge/override`（读写派发设置，每次写入调用一次 `pf override`），需要工作站返回明确的 Cell。顶栏「工单」按钮上的进行中数量来自 `GET /api/polyforge/running`：工作站只执行一次 `pf ops status`，客户端在窗口可见时每 60 秒读取一次。「完整工单」跳到工单页并选中该工单；团队消息里的工单引用（`wi_…` 或 `项目#编号`）同样跳到工单页。

工单页可以建工单：「标题」和「目标」必填，「执行方案」选填。`POST /api/polyforge/work-items` 只调用一次 `pf file create`（标题作 `--goal`，目标经 stdin 作正文，执行方案作 `--bundle`），不调用 `pf submit`，新工单不会自动提交执行。

客户端提交前会重新读取问题。工作站按实际接收时的当前步骤处理原文。界面根据回执显示记录和投递情况，步骤进展可点「刷新工单」核对。回执未知时，当前连接保留答复原文，同一个问题的提交按钮保持锁定。
