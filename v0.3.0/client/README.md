# Polyforge Client v0.3.0

Electron 安装包提供窗口和启动页：启动页列出本机（内置 Kiri 的 Mac 包）和已保存的远程主机，也可「连接已有主机」，详见下文「远程主机」。主机在 `/app/` 提供 React 界面，界面和 Pi Web 的 API 共用同一个源（HTTPS 或普通 HTTP）。主机更新界面后，在 Electron 内按 `⌘R`（Linux 按 `Ctrl+R`）刷新即可。

界面状态（主题、使用偏好、窗格与标签、侧栏宽度与开合、侧栏会话过滤、文件树展开、文件标签、数据视图的工作空间、能力档建议和 AIHub 主题）保存在主机的 `/api/client-state`，登录后载入，改动后自动保存；浏览器存储不保存这些状态，所以 Mac 版的内存会话在应用重启后也能恢复。登录前界面使用默认值。

主题默认「跟随系统」（按系统的浅色／深色并随之切换），设置 → 常规可改为浅色或深色，顶栏的主题按钮切换当前显示的主题并保存为该选择。界面框架（侧栏、顶栏、标签、按钮、菜单、设置导航、弹窗头尾）不参与文字选择，`⌘A`／`Ctrl+A` 只选中消息、代码、工具输出、预览和记忆、工单正文；按钮与菜单项用默认箭头光标，只有链接显示手形。新 Mac 应用在 preload 提供 `window.polyforgeClient.windowChrome = { titleBar: 'inset', trafficLights: { width } }` 时，界面在 `<html>` 上标 `data-titlebar="inset"`：顶栏可拖动窗口（其中的控件和弹层仍可点击），窗口左上角为红绿灯留出 `width` 宽的空位（全屏时红绿灯隐藏，空位随之取消，按 `onFullScreenChange` 跟随）；旧应用与浏览器没有这个字段，界面不变。Mac 应用提供 `setThemeSource` 时，界面在载入已保存的主题后及每次更改时把主题选择（system／light／dark）告诉它，用于窗口底色与下次启动。新 Mac 应用另在每个主机页面的主框架提供 `window.polyforgeClient.workstations`（主机列表、切换、添加、重新登录，见「远程主机」）；没有它时（旧应用、浏览器）界面只显示当前主机。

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

- 主机界面只连接提供它的主机（HTTPS 或普通 HTTP，任意主机名），用同源的登录 Cookie 认证，刷新后自动恢复登录。Mac 应用由主进程用保存的密钥登录每台主机，页面不问密码；普通浏览器在中央「设置主机」输入主机密码。
- 侧栏按工作空间分组。「工作空间」按登记顺序列出主机根目录下登记的目录，显示名称和 AIHub·项目（未配置时为「未配置项目」）；组内「+」在该目录新建会话，菜单可重命名、配置项目、重新初始化（再次运行 pf init）和移除（仍有 AIHub 映射时拒绝，目录保留）。「普通对话」是在主机根目录运行的会话。「工作空间」与「普通对话」是同一级标题（12px、700、muted 色），各带折叠箭头：「工作空间」一次收起或展开全部工作空间组，与「普通对话」的折叠互不影响；两者的折叠状态随当前连接保留（换主机时恢复展开），筛选时照常列出匹配的会话，打开或新建其中的会话会重新展开。其余会话按目录列在「未初始化目录」；目录是主机根目录下的一级文件夹时可「添加为工作空间」（对话框停在「选择已有文件夹」并选中它），更深的目录没有这个按钮。「工作空间」标题旁的「+」打开「添加工作空间」：工作空间就是主机根目录下的一级文件夹。分段选择「新建文件夹」（输入「名称」，输入时即校验：不能以 `.` 开头，不含斜杠、反斜杠、引号或控制字符，最多 64 个字符，与已有文件夹重名时不分大小写）或「选择已有文件夹」（列出未添加的一级文件夹，不含隐藏文件夹；主机无写权限的、内含工作空间或已映射目录的灰显并写明原因；选中后「名称」只读显示文件夹名）。可勾选「关联 AIHub 项目」：每个可写的 AIHub 的项目列成 `AIHub.项目` 复选框，AIHub 不提供列表时提示添加后到「设置 → 工作空间」里填写。底部一行「主机位置」：Linux 主机显示安装时的工作空间目录下的路径，Mac 本机显示容器内的 `/workspace/…`，后面另有「在访达中查看（只读）」（访达打不开时提示确认本机正在运行）。按「添加」后主机先校验全部条件（名称、文件夹、嵌套、每个 AIHub 可写且项目可读），不通过时原样显示原因、什么都不改；通过后建文件夹（新建时）、登记、写入项目映射并运行 pf init。结果页列出每次 pf init（失败时可重试，pf 原文折叠在「详情」中）和未能关联项目的 AIHub。新建会话只能在工作空间或普通对话：侧栏组内「+」、普通对话「+」和窗格的「新建会话」直接打开新标签（窗格按当前会话的工作空间，否则普通对话），默认 Pi。首条消息发出前可在输入框的 Harness 菜单改用另一 Harness：界面在同一目录新建该 Harness 的会话，原位替换标签并带走草稿，再删除被换下的空会话（`DELETE /api/sessions/<id>`，主机只删没有消息、未运行的会话）；删除失败不影响新会话，只以提示告知，被换下的会话仍列在侧栏。路由见 [主机服务说明](../workstation/service/README.md) 的 Workspaces 段。
- 会话列表滚到顶部后继续下拉（触控板、鼠标滚轮或触屏）即刷新：顶部先露出细蓝线与「继续下拉刷新」，刷新时显示「正在刷新…」；会话结束后列表也会自动刷新，主机菜单里没有刷新项。主机一次返回全部会话（接口不分页），所以没有上拉加载。顶栏不再有「刷新会话」和「主机设置」。顶栏主机菜单只列主机，没有认证或编辑连接的项：Mac 应用列出本机和全部远程主机并有「添加远程主机」，浏览器和旧版 Mac 应用只列当前主机（Mac 本机叫「本机」，其余显示主机名和端口）。退出登录在设置 → 常规 → 主机，只有浏览器显示「退出登录」，Mac 应用自动登录每台主机。浏览器未登录或登录过期时从中央「设置主机」或数据页的「登录主机」输入密码；Mac 应用在登录过期时自动请主进程重新登录，失败时中央和数据页的按钮是「重新登录」。没有工作空间时，侧栏只显示「暂无工作空间」。
- 左上角品牌下方显示主机版本，点它打开版本弹层。品牌和设置对话框共用连接时读到的同一份主机设置（打开设置不再另读一次），写入、检查更新和设置里的刷新按钮会更新这份数据；设置 → 常规 → 主机里「主机版本」右侧的「检查更新」打开的是同一个弹层。弹层出现在按钮下方，打开时立即检查。以下操作都会关闭它：点弹层外任何位置、再点一次按钮、按 Tab 把焦点移出、窗口失焦（如切到别的应用）、按 Esc（焦点回到按钮）。在 Mac 本机窗口里，弹层打开期间顶栏和品牌行暂时不能拖动窗口，所以点在那里也会关闭弹层。弹层居中显示版本号：已是最新时带绿色对勾和「已是最新版本」，有更新时显示「可更新到 X」（Mac 版本机另有「更新」按钮，进度和结果同菜单更新。主机上有终端在运行时（`GET /api/workstation/terminals`，含其他窗口的），先在弹层里提示「有 N 个终端在运行，更新会关闭它们」：「取消」不动终端；「关闭终端并更新」先关闭全部终端（`DELETE` 同一路由），再开始更新。菜单「检查本机更新…」不经过页面，由主进程在确认更新时用本机窗口的登录做同一步：有终端时原生确认框问「有 N 个终端在运行，更新会关闭它们。」，按钮「取消」/「关闭终端并更新」；查不到终端数时照常询问「更新本机到 X？」。主机仍拒绝更新时（例如仍有终端或会话在运行），结果写明原因，不再说「本机版本未变更」）；下方是「查看发布」和默认折叠的「版本回退」。
- 工单、任务页的筛选条只在列表栏上方，详情栏顶部与筛选条顶部对齐：范围下拉与搜索框（占余下宽度）一行，状态分段（仅工单）另起一行。记忆页的范围下拉在搜索框同一行。只登记了一个工作空间时只显示范围下拉，有多个工作空间时再加工作空间下拉。范围下拉的选项写作 `<AIHub>.<项目>`，工单、任务页的不筛选项为「AIHub.项目」，宽度随所选文字。尚未添加工作空间时，两页显示同一个空状态（图标、「暂无工作空间」），按钮「添加工作空间」直接打开添加对话框。
- 在本机窗口里更新本机时，工具栏下方显示当前阶段和细进度条。结束后用提示告知结果：回退或失败用错误样式，已取消只清掉进度。页面被更新刷新或重开后，会补显一次结果。这个窗口以外（浏览器或旧版 Mac 应用）没有这项显示。
- 设置 → 常规 → 使用偏好 → 侧栏：「隐藏规则」每行一个关键词，会话名称或首条消息包含它（不区分大小写）即不列出；「显示已过滤的会话」仍列出它们；「只显示最近 N 天」按会话最近活动时间（主机报告的 `modified`；未报告的会话不隐藏；默认 15，0 为全部，范围 0–365）。打开、运行中或等待答复的会话始终列出，侧栏底部显示被隐藏的数量。
- 设置 → Polyforge 的「工作空间」页签（与「AIHub」「Workflow」并列）为每个运行中或降级的 AIHub 选择项目（候选来自 `pf projects list`；AIHub 不提供时手动填写），保存时主机逐个校验项目、以 `--expect-hash` 写入 pf 映射并运行 pf init；未通过校验的项目标红且不写入，Cell 文件已变化时提示刷新后重试（pf 原文折叠在「详情」里）。pf 要求每个 Cell 至少映射一个目录：清空某 Cell 唯一工作空间的项目会被主机拒绝，提示先给该 AIHub 绑定其他工作空间或在「AIHub」页签中移除它（默认 AIHub 不能移除），并给出「打开 AIHub X 设置」（切到「AIHub」页签并选中该 AIHub）。列表里每个工作空间的副标题和详情页头都是它的主机位置（Mac 本机的详情页头另有「在访达中查看（只读）」）。pf 有映射但未登记的目录可在此「登记」：只有主机根目录下的一级文件夹能登记，更深的目录注明不能登记。「AIHub 详情」的「更换 Token」在主机已连接且 AIHub 配置有效时出现：新 Token 只经 stdin 交给 `pf cell rotate-key`，由 AIHub 校验后写入，提交后输入框立即清空。非默认 AIHub 的详情有「移除 AIHub」：二次确认后由主机运行 `pf cell remove`，Host 停止该 Cell、删除它的本机配置文件（含工作空间映射），状态目录保留；Cell 仍有工单、排队提交或运行中的任务时 pf 拒绝，界面一句说明，pf 原文折叠在「详情」里；成功后回到 AIHub 列表并刷新。
- 两种 Harness 共享 `/api/sessions`、会话详情与删除未用会话、`/api/agent/new` 的 `ensure_session`，单会话的 `prompt`、`abort`、`lease` 路由，以及页面事件流 `/api/stream`。Claude 运行操作要求 `/api/claude` 确认 `available: true`。未知 Harness 可查看历史。
- 每个窗口只有一条长连接：页面事件流（`GET /api/stream`）。会话窗格的订阅（同时最多 4 个）和 Shell 终端都是这条流上的通道，用短请求打开、关闭和输入，所以 HTTP/1.1 下也不会占满浏览器对同一主机的 6 条连接；同一主机开多个窗口时各有各的流。流断开时，每个窗格按下面的恢复流程重新订阅，新订阅共用重新建立的一条流；这个窗口的终端都随旧流结束，各自的标签里可「重新启动」。刷新页面后，打开 Shell 会重新启动一个终端。
- 打开空闲历史不会启动 Agent。发送前等待订阅的 `connected`。断线后执行有界重连，恢复时检查 lease、重读历史，并读取仍在运行的会话快照。会话和草稿保持原位。超出重试预算后，在消息列表顶部继续下拉即刷新历史（与会话列表同一手势和细指示，没有刷新按钮）。发送回执丢失时，先下拉刷新并核对历史，再决定是否手动重发。
- 每条消息下方的操作同 Pi Web：用户消息为「复制 · 从此处编辑 · 新会话 · 时间」，回复为「复制 · 时间」（时间只在一轮最后一条回复下），按钮在悬停或聚焦时出现，触屏常显。「新会话」从这条消息之前分出独立会话，在同一窗格新开标签（`fork`，按历史行 id）。「从此处编辑」把消息原文放进输入框，发送后在同一会话内从这条消息之前继续（`prompt` 带 `editOf`）：Pi 由主机在原生会话树里换到新分支，Claude 以 `--resume-session-at` 截断续写，被替换的轮次留在原生记录的旧分支上；Claude 的首条消息和压缩前的消息无法这样编辑，主机拒绝并提示改用「新会话」。输入框上方的状态行只保留「空闲/运行中」和「总结」。会话宽度为「适度」或「窄」时，输入框上方的分隔线、提示、信息行和输入框与消息列同宽、居中。
- 在设置里保存 Harness 相关设置（连接、模型、默认值、启用停用、Effort 档、Harness 安装与登录）后，所有打开的会话立即重读 Harness、模型与 Effort 选项（主机同时丢弃各会话 30 秒的目录缓存）；关闭设置时再同步一次。
- 界面可回答主机通过事件流提供的确认、选择、文本输入和编辑请求。过期请求无法再提交，回执未知时保留提示。主机未向桌面提供的请求仍可在 Pi Web 查看。点击「停止」后等待主机确认。若后台任务阻止停止，桌面会列出受影响的任务，可在 Pi Web 核对后强制停止。停止后会话显示「已暂停」，点「恢复」重新连接同一会话的运行时。
- 会话空闲时可在输入框工具栏选择主机目录中的模型和 Effort，发送首条消息前也可配置。运行期间控件保留当前选择并禁用。模型按钮的提示写明运行时报告的模型和 Effort，权限按钮的名称写明已请求和当前生效的权限档，缺失值显示「未报告」。未选权限档时 Pi 和 Claude 都按原生默认运行：可直接运行终端命令（不逐条确认），并加载技能；按需确认、项目内授权、只读是可选的限制。已请求的档位不可用时，权限菜单提供「恢复原生默认权限」。
- 输入框旁的用量环显示主机报告的上下文用量（百分比与「已用 / 上限」tokens）。空闲会话取自 lease，运行中随事件流更新；未报告时显示「用量未报告」。点开用量环是「上下文用量」弹框，只放本会话的数据：标题下是 Harness 与模型；顶部「已用 / 窗口 tokens」和百分比，下面的进度条在自动压缩阈值处有一道虚线刻度；然后是「距自动压缩还剩 N tokens」（Harness 关了自动压缩时为「自动压缩已关闭」）、「上下文构成（估算）」（仅 Claude：按 Claude 给的顺序列出占窗口的分类及其 tokens 和占比，延迟加载的工具定义合成一行灰字；剩余空间和压缩缓冲不单列）、「本会话累计」（输入、输出、缓存读、缓存写，有缓存时加缓存命中率，费用大于 0 时加「估算费用（按标价）」；Claude 含子 Agent），最后是统计口径的脚注。主机没报告的数据整行不显示，不写「未知」；一项都没有时只显示「发送消息并收到回复后显示用量。」。用户消息显示发送时间（如「11月25日 14:51」），排队的引导与后续消息逐条列出首行。
- 附件和记忆引用随草稿按会话保存：附件（每条最多 8 个、合计 20 MB）显示在输入框内，非图片文件先上传到 `.polyforge-attachments/`，发送时在正文后附 `@路径`；记忆页「引用到当前会话」把记忆作为可移除的引用附上，发送时以 `［引用记忆］标题` 块拼在消息末尾。
- Pi 的更早历史在滚近顶部时按游标自动加载（Pi Web 的预取），也可点「加载更早记录」。Claude 在桌面显示最近历史，更早记录可在 Pi Web 查看。Pi 在收到首条消息前可能没有持久历史。真实模型验收需要已授权的主机、有效模型凭据及可信 HTTPS。

## 远程主机

Mac 应用可以同时保存本机和多台远程主机，每台主机一个窗口。

- 页面侧（新 Mac 应用的 `polyforgeClient.workstations`；旧应用和浏览器没有它，只显示当前主机，旧应用的设置 → 主机另有一行「更新 Polyforge Mac 应用后可添加和切换远程主机。」）：
  - 顶栏主机菜单：本机在前（提示「这台设备」），远程主机显示地址，当前项打勾，离线的标「离线」；打开菜单时重新探测各主机。选中另一台即打开它（当前窗口隐藏），失败用提示说明；主机拒绝已保存的密钥时打开「填写主机地址」，焦点在密钥框。
  - 「添加远程主机」对话框有两种方式。「新建 Docker 主机」：填名称、地址（协议、主机名与端口）、对外端口、数据目录（默认 `~/polyforge/data`）和工作空间目录（默认 `~/polyforge/workspace`，未手改前随数据目录变为同级的 `workspace`）；密钥由应用生成、只在此处显示，已写进实时生成的安装命令（先下载安装包、解包，再以 `--key-stdin` 运行 `install-workstation.sh`），安装包地址和 `--version` 来自本机镜像的频道与镜像里种子的 Bundle 版本（`installerSource()`，读 `seed/bundle-version`，不需要 update-config.json；取不到时不提供这种方式）。「连接已有主机」只填名称、地址和密钥。粘贴带 `https://` 或 `http://` 的地址会自动选好协议；普通 HTTP 任意地址都可以，对话框提示「HTTP 会明文传输密钥，只适合内网或 VPN。」。「测试」不保存；「添加并打开」由主进程复核、登录成功后才保存，并打开新主机。校验规则与安装命令在 `src/shared/workstation-install.ts`，文案集中在 `src/shared/workstation-copy.ts`。
  - 设置 → 常规 → 主机：「当前主机」（名称、地址、连接状态、主机版本与「检查更新」）、Harness 安装状态、「所有主机」列表（当前 / 在线 / 离线 / 地址不符 / 未检查）。点其他主机进入它的页面：「打开主机」「修改地址或密钥」「移除」（二次确认，只删这台 Mac 上的地址和密钥）。当前主机若由「新建 Docker 主机」添加，另列「安装参数」和「复制重装命令」（运行时提示输入密钥）。
  - Mac 本机的设置 → 主机有「导出数据」：选文件夹后把本机的两个数据卷打包成一个 `polyforge-backup-<UTC 时间>.tar.gz`（0600），导出期间本机暂停，进度来自应用（检查、暂停、导出、恢复）；完成后提示文件路径，页面上留一行路径和「在访达中显示」；取消不提示，失败显示原因。备份含登录凭据和密钥，请妥善保管；恢复步骤见 [Kiri 说明](../workstation/kiri/README.md)。
- 存储（主进程，`userData` 下）：
  - 列表 `remote-workstations.json`（0600，schema 1）记录 id、名称、origin 和可选的安装参数，不含密钥；损坏时另存为 `remote-workstations.json.invalid-<时间>`，以空列表启动。
  - 密钥 `remote-workstation-keys/<id>`（目录 0700、文件 0600，1 字节格式号 0 加 UTF-8 密钥）；读取时检查不跟随符号链接、普通文件、属主和单一硬链接。不用钥匙串，也不用 safeStorage。孤儿密钥要等列表读取成功后才清理。
  - 上次所在的主机记在 `last-workstation`。
- 登录：主进程在每个 origin 专用的纯内存分区里用 Electron net 先 GET、再 POST `/api/web-auth`（带 Origin，走系统信任链，应用不处理证书），确认 `pi_web_session` 已写入后才显示页面。登录 12 小时过期后，页面自动调用 `signInAgain()`，主进程用保存的密钥重新登录并刷新页面；仍被拒绝时页面打开「填写主机地址」。
- 窗口与启动：切到其他主机时原窗口只隐藏，本机容器继续运行；「检查本机更新…」只在显示本机窗口时可用。只有本机时直接启动本机；有上次的主机时直接进入它，打不开才停在启动页并显示列表和原因。菜单「连接设置」显示启动页列表，不停本机；关闭当前窗口会关闭全部主机窗口并停掉本机。
- 移除远程主机只删除这台 Mac 上的列表项、密钥、窗口和分区数据，远程主机本身不受影响。
- 风险（各一行）：普通 HTTP 会明文传输密钥和 Cookie，只适合内网或 VPN；远程密钥以 0600 明文文件放在 `userData`，Time Machine 备份里也有；每个主机页面都拿得到这套桥，被篡改的远程 Bundle 可以列出其他主机的名称和地址、触发打开或添加，但读不到密钥；隐藏的缓存窗口一直占用内存并保持事件流；安装命令里的密钥会留在远程机器的 shell 历史里。

## 右侧栏

顶栏右侧的图标切换四个大类（工单、团队消息、文件、Shell），再点一次收起。每个大类有自己的一排标签，就是右侧栏的 header；它和左侧会话标签栏同高，都用 `--shell-tabs-height`（32px，触屏 42px）。标签排可横向滚动，竖向滚轮也会转成横向；当前标签会自动滚进可见区。键盘操作与左侧标签相同：←/→/Home/End 切换，Delete 关闭可关闭的标签。header 右端是本类的按钮（如刷新）和「收起」。通用组件是 `SidePanelTabs.tsx`。

- 工单：固定两个标签，「进行中的工单」和「进行中的任务」，各带数量。两个数量在打开工单栏时各读一次，不轮询；刷新按钮只重读当前标签。任务列表来自 `GET /api/polyforge/tasks`，不带 `workspace` 参数，所以包含主机上登记的全部工作空间。列表只显示 `running` 的任务，行内是标题、项目、模型和已运行时长。点开一行显示任务编号、项目、AIHub、模型、开始时间和报告摘要（`report_tail`）；「在任务页查看」跳到工单页的「任务」分段，并选中这项任务。
- 文件：最左是固定的文件树标签，显示会话目录名，提示里是完整路径；后面是打开的文件。
  - 文件树：行高 24px（紧凑列表 22px），行间无间隙。每级缩进 14px，每级有一条参考线。图标按类型分为文件夹、文件、Markdown、代码、JSON、图片、配置，都是单色线框。树从会话目录的内容开始，会话目录本身始终展开。
  - 文件标签：点文件会打开它的标签并切过去；已经打开的文件只切换。同名文件在标签上补上一级目录（`README.md · docs`）。标签可用 ×、鼠标中键或 Delete 关闭。每个会话最多 10 个文件标签，打开第 11 个时，自动关闭最久没看的那个（当前标签不会被关），并用读屏提示告知。每个会话的已打开文件和当前标签存在 client-state 的 `fileTabs` 里，刷新后恢复；内容在标签显示时重新读取。换会话就换成那个会话的标签。
  - 文件视图顶部有一条 28px 工具条：相对路径、「预览 / 源码」（JSON 为「格式化 / 原文」，只对 Markdown、JSON、SVG 出现）和「插入草稿」（在草稿末尾加 `@路径`）。按扩展名决定怎么显示：
    - Markdown：用会话消息同一个渲染器（react-markdown + remark-gfm），不渲染原始 HTML，图片显示为文字。
    - 代码（ts/tsx/js/jsx/json/sh/py/go/css/yaml/md/diff/toml/rs/sql/html/xml 等）：带行号，不自动换行。语法高亮用 `refractor`（Prism 语法）。高亮模块 `code-highlight.ts` 按需加载：refractor 核心和每种语法各是一个单独的 chunk，打开第一个代码文件时才下载。token 颜色在 `code-highlight.css` 里，用主题变量写成，浅色和深色都适用。会话消息里的代码块也可以复用这个模块。
    - JSON：逐个 token 重新缩进，大整数、`1.50` 这类字面量保持原样；解析失败就显示原文，并提示「JSON 无法解析」。
    - 图片（png/jpg/jpeg/gif/webp）：读 `file-image` 路由（base64），以 `data:` URL 显示在棋盘格底上，下方是尺寸和大小。SVG 放进 `<img>` 显示，里面的脚本不会执行。
    - 其他文本：用 `<pre>` 显示，自动换行。
  - 降级：
    - 文本超过 256 KB 时，只显示前 256 KB，并注明总大小；Markdown 和 JSON 在这种情况下只显示源码。
    - 超过 1,000 行或 10 万字符时不做高亮。
    - 二进制文件（415）显示「二进制文件（大小），不预览」。
    - 图片超过 5 MB（413）显示「图片过大」。
    - 空文件显示「此文件为空」。
    - 文件不存在或读取失败时，标签保留，在标签里显示原因。
    - 以上各种情况都保留「插入草稿」。
  - 读取接口：`GET /api/sessions/<id>/files`、`file-preview` 和 `file-image`，见[主机服务说明](../workstation/service/README.md)。
- Shell：每个终端一个标签「终端 N」（编号只增不减），标签上的圆点表示连接中、运行中、已退出或出错，提示里是主机名、起始目录和状态。
  - 第一次打开 Shell 时自动在主目录（HOME）启动「终端 1」。header 的「+」在主目录新建终端；「+」旁的下拉菜单有「在主目录新建终端」和「在会话目录新建终端」（当前会话的目录，没有打开会话时不可用）。
  - 每个窗口最多 4 个终端，满了「+」置灰；整台主机最多 8 个（含其他窗口和登录），超出时显示主机的说明。
  - App 按主机连接挂载 Shell 栏，只在换主机或关闭页面时卸载：切到别的大类、收起右侧栏或换会话时，终端继续运行。每个终端常驻，非当前的标签只是隐藏。
  - 标签的 ×（或 Delete、鼠标中键）关闭标签并结束其中的进程。终端退出后标签保留，显示原因和「重新启动」（在原目录换一个新终端）。关掉最后一个标签后不会自动新建，显示「新建终端」。
  - 命令以主机账户的权限运行。主机侧的路由与限制见[主机服务说明](../workstation/service/README.md)的 Event stream 一节。
- 团队消息：不分标签，header 保留标题，高度相同。

## 工单栏

连接主机后，点击「工单」查看当前主机上的活动工单（右侧栏「进行中的工单」标签；「进行中的任务」标签见上一节）。打开工单可读所属 AIHub、步骤状态和待答问题，并可修改下次派发设置（步骤启用、Harness、模型、Effort）。工单栏使用 Pi Web 的 `/api/polyforge/cards`（工单列表）、`/api/polyforge/watch`、`/api/polyforge/answer` 和 `/api/polyforge/override`（读写派发设置，每次写入调用一次 `pf override`），需要主机返回明确的 Cell。顶栏「工单」按钮上的进行中数量来自 `GET /api/polyforge/running`：主机只执行一次 `pf ops status`，界面在窗口可见时每 60 秒读取一次。「完整工单」跳到工单页并选中该工单；团队消息里的工单引用（`wi_…` 或 `项目#编号`）同样跳到工单页。

工单页可以建工单：「标题」和「目标」必填，「执行方案」选填。`POST /api/polyforge/work-items` 只调用一次 `pf file create`（标题作 `--goal`，目标经 stdin 作正文，执行方案作 `--bundle`），不调用 `pf submit`，新工单不会自动提交执行。

界面提交前会重新读取问题。主机按实际接收时的当前步骤处理原文。界面根据回执显示记录和投递情况，步骤进展可点「刷新工单」核对。回执未知时，当前连接保留答复原文，同一个问题的提交按钮保持锁定。
