# Polyforge 主页（polyforge.silgrid.ai）

静态中文主页、`/verify/` 校验页和一行安装脚本 `install-mac.sh`（预览版 rc）与每个频道各一份的 `install-mac-<频道>.sh`，以及给了 Linux 安装包信封的频道各一份的 Linux 主机一行安装脚本 `install-linux-<频道>.sh`。页面只请求本站的 VM 本地名单（无 CDN 字体、脚本、统计），在 VM Caddyfile 的 CSP（`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`）下工作；浅色／深色跟随系统，手机可用。方案见 plan-distribution v2 §3.1、§5.3。

## 开发频道入口

主页默认隐藏开发频道：浏览器只接受 `#key=<URL 编码的 AIHub key>`，以 UTF-8 编码计算 SHA-256，小写十六进制与同源 `/dev-channel-hashes` 的 VM 本地名单逐行比对。每次打开／刷新都重新读取（`no-store`），片段变动也立即重新检查；名单缺失、请求失败、内容错误、Web Crypto 不可用时隐藏。静态发布只含校验脚本，不含 key 或名单；站点没有收集 key 的输入框。片段不随 HTTP 请求发送，但持有链接的人可读到 key：不要分享含片段的 URL。这只是 UI 入口隐藏，`dl` 频道下载与安装脚本仍公开；名单 SHA-256 也可由匿名访问者看到，不能用于鉴权。

开发版入口就是开发版一栏：dev 频道的 Mac 应用（这个包带 `dev: true`，装上的是开发版应用，见 `client/README.md`「更新频道」）和带 `--dev` 的 Linux 主机命令；其他频道一栏的 Linux 命令不带 `--dev`。

当只有 dev Mac 信封（还没有 rc/release）时，主页不向匿名用户展示 dev 首屏下载，但正式／预览版的占位提示仍可见；需要可下载的非 dev 频道须先发布对应信封。

## 构建

```sh
node site/build.mjs --mac-envelope <频道>=manifest-<版本>.json ... [--android-envelope <频道>=android-manifest-<版本>.json ...] \
  [--installer-envelope <频道>=installer-manifest-<版本>.json ...] \
  --public-key dev.pem --out <目录> [--primary rc] [--dl-origin https://dl.polyforge.silgrid.ai] [--site-origin https://polyforge.silgrid.ai]
```

- 频道：`release`（正式版）、`rc`（预览版）、`dev`（开发版），每个频道最多给一个 mac 信封和一个 android 信封（`<频道>=<文件>`，可重复）；没有 mac 信封的频道不给 android 信封。`--primary`（默认 `rc`）是主频道：首屏按钮、完整的平台网格、`/verify/` 与 `install-mac.sh` 都跟它，它必须有 mac 信封。发布工具（`tools/release/vm/lib/stage.mjs`）按频道取本次上传的信封，否则取镜像目录里线上的；演练的 test 频道只给 `test` 一个频道（`--primary test`）。
- 只用 Node 24 标准库，不联网。先用公钥验签每个信封 `{key, payload, signature}`（密钥名固定 `dev`：三个频道共用一把钥匙；`--primary test` 时是 `test`），payload 的 `channel` 必须是给它的那个频道，再读 payload；版本、下载链接、大小、sha256 都来自 payload，页面里没有写死的版本。
- 页面文件：`src/index.html`（含首屏「主机页」窗口示意）、`src/workflow.html`（工作流 SVG，宽版给桌面、竖版给手机）、`src/verify.html`、`src/404.html`、`src/copy.js`、`src/dev-channel.js`、`src/style.css`（布局在前，配色和首屏示意样式在文件末尾；SITE2 的方向 A，owner 12-03 选定，方向 B 和 `--design` 开关已删除）。强调蓝就是应用图标的蓝 `#2856d8`（`apps/brand/icon-master.svg`，owner 12-04）；其余强调色由它在 OKLCH 里推出，算法写在配色块开头的注释里。工作流图、首屏示意窗里的蓝都引用这些变量，不另写蓝色色值。
- 页面结构（owner 12-03 定位，12-05 改为三种用法并列）：首屏 = 「一个人、一个团队，或一支云端智能体军团」+ 副标题「都按同一套标准工作流，和智能体一起交付。」→ 「三种用法」三张卡（`#modes`：单人使用 / 团队协作 / 云端智能体军团，各为图标与标题一行 + 一句话 + 「怎么开始」链接；桌面 3 栏、手机 1 栏，卡内三行用 subgrid 跨卡对齐；页内链接指 `#download`、`#platforms`，文档链接以 `build.mjs` 的 `DOCS` 为前缀——公开仓库 `polyforge/polyforge-286` 分支的 `docs/`，因为公开 main 还是 v0.2.4，0.3 进 main 后改指 `blob/main`；`build.test.mjs` 核对链接指向本仓库真实存在的文档标题）→ 工作流图（工单 → 分析 → 构建 → 评审 → 验证 → 发布，智能体执行、人确认/答复/裁定、团队记忆）→ 项目进度（个人和团队，工单状态列表示意）→ 为工作流服务的六张功能卡（工作流、团队记忆、多种 Harness、内置/团队 AIHub、主机、客户端；桌面 3×2、平板 2 栏、手机 1 栏，图标在左、标题在右同一行，SITE6）→ 下载（频道切换 + 五个客户端平台：Mac / Windows / Linux / Android / iPhone）→ 校验说明。下载区只放客户端（owner 12-03，SITE5）：Windows 和 Linux 桌面客户端还没构建，卡片是虚线、灰色的 `.platform-soon`，标题里带「即将推出」标签（`<h4>Windows <span class="soon">即将推出</span></h4>`），没有下载链接、按钮和「详细信息」；Linux 远程主机不是客户端下载，主页只在「主机」功能卡里提一句，并在下载网格下方加一行 `<p class="note hosts-note">`「Linux 服务器可在应用里用向导添加为远程主机。」（页面不出现「工作站」「客户端」「宿主机」「Cell」，`build.test.mjs` 扫描三个页面），不写安装步骤。文案从简（owner 12-03，SITE3）：首屏 = 标题 + 一句副标题（≤ 40 字）；每节 = 标题 + 至多一句导语（≤ 35 字）；要点每条 ≤ 18 字、每组 ≤ 3 条；功能卡 = 图标与标题一行 + 一句描述（28–40 字，3 栏卡片里两行内，SITE6）。下载卡只放版本、大小和主操作，sha256、固定地址、签名/Gatekeeper 说明、versionCode、默认数据目录等收进 Mac、Android 卡的原生 `<details>`「详细信息」（无 JS）。流程一律写成编号步骤（owner 12-03，SITE4）：`<ol class="steps">` 每组 ≤ 6 步、每步 ≤ 20 字（汉字计 1，ASCII 字母数字计 ½，标点、箭头和 `<code>` 不计），界面路径写成「设置 → 对外访问 → 手机」；需要时加一行短提示 `<p class="note">`；文件、版本、发布、固定地址、sha256 等事实放 `<dl class="facts">`（左标签、右等宽值，sha256 带复制按钮，用 `copy.js` 的 `data-copy`）；iPhone 卡没有可下载文件：5 步浏览器配对（PWA，主机 0.3.0-dev.27 起：对外访问 → 装 Tailscale → 「添加手机」→ 相机扫码点「登录此浏览器」→「添加到主屏幕」并粘贴新配对链接，标签与主机页面一致）和一行旧主机兜底提示（SITE6）。`/verify/` 的核对步骤、脚本审阅命令和脚本校验过程同样是编号列表。`build.test.mjs` 断言这些长度规则。每个页面（主页、`/verify/`、404）页头最右是 GitHub 图标链接 `https://github.com/silgrid/polyforge`（内联 SVG、`currentColor`、新标签页 `rel="noopener noreferrer"`，手机上也显示；`build.mjs` 的 `githubLink`）。频道切换用纯 CSS 单选框（`:has()`，无 JS）；不支持 `:has()` 的浏览器所有频道都显示。
- Linux 主机命令（owner 12-10）：给了某频道的 Linux 安装包信封（`installer/manifest.json`，payload `kind: installer`、`file` = `polyforge-host-installer-v<版本>.tar.gz`、`size` ≤ 64 MiB、`sha256`，同一把钥匙验签，没有 mac 信封的频道不收）时，该频道一栏的网格下、远程主机提示之后多一块「在 Linux 服务器上装主机」：一行 `curl -fsSL <主页>/install-linux-<频道>.sh | sudo bash -s -- [--dev] --scheme https --host HOST --port 443 --data-dir /srv/polyforge/data --workspace-dir /srv/polyforge/workspace`（只有开发版一栏带 `--dev`），复制按钮，一行提示「把 HOST 换成服务器的域名或 IP，运行时输入主机密钥」。`install-linux.sh` 是模板：`build.mjs` 填入该频道安装包的版本、文件名、大小、sha256、下载站和频道；脚本整体包在 `main "$@"` 里，用 curl（只 https）把安装包下到临时目录，核对大小和 sha256，解包后以原样的参数运行 `install-workstation.sh`；参数里没有 `--key`/`--key-stdin` 时从终端（`/dev/tty`）问主机密钥，经标准输入交给安装器（不进 argv）；临时目录在退出时删除。发版工具（`tools/release/vm/lib/stage.mjs` `siteBuilderArgv`）按频道取本次上传的、否则线上的安装包信封传入。
- 输出：`index.html`、`verify/index.html`、`404.html`、`style.css`、`copy.js`、`dev-channel.js`、`favicon.svg`、`install-mac.sh`、每个有 mac 信封的频道一份 `install-mac-<频道>.sh`、每个有安装包信封的频道一份 `install-linux-<频道>.sh`、`SHA256SUMS`。输出目录必须不存在或为空。
- 安装脚本地址：`<主页>/install-mac.sh` 是主频道的脚本，与 `<主页>/install-mac-<主频道>.sh` 字节相同；主频道按 rc、release、dev 的顺序取第一个有 Mac 版的频道（发布工具的 `vm/lib/stage.mjs` 选定，`--primary` 传入），所以预览版还没有 Mac 版时主页以开发版为主区；`<主页>/install-mac-<频道>.sh`（`release`、`rc`、`dev`）各钉该频道线上 mac 信封的版本、文件、大小、sha256 和同一把公钥。频道还没有 Mac 版时没有它的脚本（404）。Mac 应用按用户选的频道用 `curl -fsSL <主页>/install-mac-<频道>.sh | sh`。
- 发布顺序：主页最后上线（plan v2 §4.4），所以脚本里钉的版本永远已经在 dl 上。

- 下载按钮用固定地址 `<dl>/channels/<频道>/mac/latest`、`…/android/latest`；Mac 信封带 `dmg` 时（dev.28 起，owner 12-03），首屏「下载 Mac 版」和 Mac 卡主按钮改指 DMG 的固定地址 `…/mac/latest.dmg`，显示的大小是 DMG 的，zip 降为卡里一行「或下载 zip 包」（仍是 `…/mac/latest`），提示一行「打开后拖进「应用程序」」（ad-hoc 时接「首次被拦：按住 Control 点按 → 「打开」」），「详细信息」里先列 DMG 的固定地址和 sha256、再列 zip 的，`/verify/` 多列 DMG 的带版本链接、大小、sha256 和 `shasum` 核对命令；`install-mac.sh` 仍钉 zip。固定地址由下载站 302 到频道上线签名清单当前指向的带版本文件（`latest.dmg` 指向清单 `dmg.file`，见 R/vm/PROVISION.md「Stable "latest" URLs」）；按钮文字、版本、大小、sha256 仍取自信封，固定地址和 sha256 在「详细信息」里。`/verify/` 页仍链接带版本的文件（它校验的就是那一个文件）。
- 下载区按频道切换：正式版 `release`、预览版 `rc`、开发版 `dev`（纯 CSS 单选框，默认选中主频道）。主频道一栏是完整的平台网格（Mac 应用 + `install-mac.sh` 命令；给了它的 android 信封时再列 Android APK，否则显示「Android 版尚未发布」）；其他频道有 mac 信封时是一张精简的 Mac 卡（版本、大小、`install-mac-<频道>.sh` 命令、该频道 `…/mac/latest.dmg`（或 `latest`）按钮）和可选的 Android 卡（`…/android/latest`），没有时显示「<频道>尚未发布，可先使用预览版」。

### 依赖的信封字段（`mac/manifest-<版本>.json`）

| 字段 | 要求 |
|---|---|
| 信封 | 恰好 `key`、`payload`、`signature` 三个键；`key` = `dev-`（三个频道共用的密钥名）+ 公钥 DER（SPKI）sha256 的前 16 位十六进制；`signature` 是对 payload 原始字节的 Ed25519 签名（64 字节，Base64） |
| `schema` | `2` |
| `kind` | `"mac-app"` |
| `channel` | 等于给它的频道（`--mac-envelope <频道>=…`） |
| `version` | 发布版本：`X.Y.Z`、`X.Y.Z-<词>.<数字>`、桥接版本 `0.3.0-rc.3.1`，或再加开发号 `.dev.<数字>`（如 `0.3.0-rc.4.dev.2`） |
| `published` | ISO 时间 |
| `arch` | `"arm64"` |
| `file` | `[A-Za-z0-9][A-Za-z0-9._+-]*.zip`，位于 `<dl>/channels/<频道>/mac/` |
| `size` | 正整数，≤ 1 GiB |
| `sha256` | 64 位小写十六进制 |
| `minMacOS` | 如 `"14.0"` |
| `signing` | `"adhoc"` 或 `"developer-id"`（决定页面上的首次打开说明） |
| `dmg` | 可选：同一个 app 的 DMG，恰好 `file`（`[A-Za-z0-9][A-Za-z0-9._+-]*.dmg`，与 zip 同在 `<dl>/channels/<频道>/mac/`）、`size`（正整数，≤ 1 GiB）、`sha256` 三项。dev.27 及以前的信封没有它，页面只给 zip |

### Android 信封字段（`android/manifest-<版本>.json`，可选）

| 字段 | 要求 |
|---|---|
| `schema` / `kind` / `channel` | `2` / `"android-apk"` / 等于给它的频道 |
| `version` | 频道版本：同 Mac 信封的发布版本，或 `X.Y.Z-<词>.<数字>` 再加一段 `.<字母数字>`（如 `0.3.0-dev.25.s0`） |
| `published` | ISO 时间 |
| `file` | `[A-Za-z0-9][A-Za-z0-9._+-]*.apk`，位于 `<dl>/channels/<频道>/android/` |
| `size`、`sha256` | 同 Mac |
| `versionCode` | 正整数 |
| `versionName` | 可选，`[0-9A-Za-z.+-]{1,64}`（页面显示它，缺省显示 `version`） |
| `minSdk` | 21–99 的整数（页面换算成 Android 版本号） |
| `certSha256` | 可选，APK 签名证书 SHA-256（只在 `/verify/` 显示） |
| `minHost` | 可选，发布版本（同 Mac 信封的 `version`）：APK 配对所需的最低主机 Bundle 版本（来源 `android/app/build.gradle.kts` 的 `val minHost`，发布工具 `R/lib/android-pin.sh` 写入）。有它时「详细信息」显示「主机 需 <minHost> 或更新」，没有就不显示这一行（SITE6） |

payload 用紧凑 JSON（`JSON.stringify`）；`install-mac.sh` 运行时在 payload 里按 `"kind":"mac-app"`、`"version":"…"`、`"file":"…"`、`"size":N`、`"sha256":"…"` 查找（会先去掉空白）。

## install-mac.sh

源文件 `site/install-mac.sh` 是模板：`build.mjs` 填入 `PF_*` 钉值和公钥，并把 `workstation/channel/segfetch.sh` 里 `BEGIN/END segfetch-lib` 之间的函数原样内联。生成的脚本约 410 行（下载器约 250 行），超出 plan 预估的 200 行；没有压缩或删注释，便于审阅。

| 项 | 行为 |
|---|---|
| 检查 | macOS；`uname -m` 为 arm64，或 `sysctl hw.optional.arm64` 为 1（Rosetta 下的终端）；`sw_vers` ≥ `minMacOS` 的主版本；`PF_APP_DIR`（默认 `/Applications`）可写，否则提示 `PF_APP_DIR=~/Applications`；从不 sudo |
| 信封 | 取 `mac/manifest-<版本>.json`（不可变文件，不取会移动的 `manifest.json`），核对 key id 和上表字段与钉值一致。本机 `openssl pkeyutl -rawin` 能校验 Ed25519 时同时验签（失败即退出）；macOS 自带的 LibreSSL 不能，脚本明说「未校验签名」，信任依据是 HTTPS 加钉住的 sha256 |
| 下载 | 内联的 segfetch：10 条 HTTP/1.1 连接，`~/Library/Caches/Polyforge/install/<file>.d/` 里分段续传，核对大小和 sha256；缓存里已有正确的 zip 就跳过下载 |
| 安装 | `ditto -x -k` → 只允许 `Polyforge.app` 一项 → `codesign --verify --deep --strict` → `pgrep -x Polyforge` 时 `osascript` 请它退出，最多等 120 秒（本机主机正在运行时应用先停它，最多约 90 秒） → 旧应用改名 `Polyforge.app.previous-<UTC>` → 装入新应用 → 删除旧应用；任何失败（含 Ctrl-C）都把旧应用放回原处 |
| 不做 | 不改系统设置，不碰 Kiri 和卷，不运行 `xattr`（curl 下载的文件本来就没有隔离标记） |
| 演练 | `sh install-mac.sh --dry-run` 或 `curl … | sh -s -- --dry-run`：做全部检查和信封核对，打印将执行的步骤，不下载、不改动 |

整个脚本包在 `main "$@"` 里，`curl | sh` 下载不完整时不会执行半截脚本。

## 测试

```sh
node --test site/test/build.test.mjs
unshare -n sh -c 'ip link set lo up && exec "$@"' netns site/test/install-mac.test.sh
bash site/test/install-linux.test.sh
PLAYWRIGHT_BROWSERS_PATH=<playwright 浏览器目录> unshare -n sh -c 'ip link set lo up && exec "$@"' netns env SITE_CADDYFILE=<发布工具>/vm/files/Caddyfile.tmpl node site/test/smoke.mjs
```

- `build.test.mjs`：页面和脚本的钉值（含 Linux 主机命令：只有开发版一栏带 `--dev`，`install-linux-<频道>.sh` 钉住各自的安装包，坏的安装包信封被拒）、`SHA256SUMS`、各种坏信封被拒绝，并按 `/verify/` 页上的命令原样用 OpenSSL 3 验一次签；浅色 `--accent` 和 favicon 底色都等于从 `apps/brand/icon-master.svg` 读出的图标蓝，强调色文字、按钮在浅色和深色下对比度都 ≥ 4.5:1。
- `install-linux.test.sh`：生成的 `install-linux-dev.sh` 按主页那一行的方式（`bash -s --`）运行，桩 curl 提供一个记录参数和标准输入的假安装包：参数（含 `--dev`）原样到 `install-workstation.sh`、只下钉住的文件、不留临时目录、`--key-stdin` 时转交标准输入、没有密钥又没有终端时不运行安装器、大小或 sha256 不符时不解包、脚本被截断时什么都不做。
- `install-mac.test.sh`：用桩替代 `uname`、`sw_vers`、`sysctl`、`ditto`、`codesign`、`pgrep`、`osascript`、`open`、`xattr`，下载站是 `workstation/channel/test/test-server.mjs`；在 dash、`bash --posix` 下运行（`INSTALL_TEST_SHELLS` 可加 bash 3.2 包装）。
- `smoke.mjs`：用 `client/` 已安装的 Playwright，按生产 CSP 加载每个页面（浅色／深色 × 桌面／手机），断言没有控制台错误、失败或越域请求、CSP 违规和横向溢出，正文对比度 ≥ 7，首屏「下载 Mac 版」在第一屏内，「三种用法」三张卡完整显示（桌面一行 3 张、手机 1 栏，文字无裁切，页内链接目标存在），工作流图按设备显示宽版或竖版，频道切换（正式版、预览版、开发版，默认预览版）可点击也可用方向键，开发版一栏的下载链接指向它自己的频道，下载区五张客户端卡（Windows、Linux 为「即将推出」虚线卡，无链接和按钮，网格下一行远程主机提示和预览版的 Linux 主机命令（不带 `--dev`），没有向导式的主机安装步骤），两个「详细信息」（Mac、Android）默认收起、可用 Enter/空格展开收起（展开后 sha256 可见），全部展开时步骤和键值表不溢出、sha256 复制按钮复制的是 sha256，每页页头最右有 GitHub 链接（地址、新标签页、rel、aria-label、20×20 图标、颜色跟随 currentColor），复制按钮复制的是安装命令。`SMOKE_SHOTS=<目录>` 保存截图。`名单匹配后开发版入口给 dev 频道的 Mac 应用和带 `--dev` 的 Linux 主机命令。`SITE_CADDYFILE=<Caddyfile>` 时另核对 CSP 与 VM Caddyfile 站点块逐字相同（不设则跳过这一项）。
- `test/fixture.mjs` 只为测试生成一次性 Ed25519 密钥和信封；正式签名工具是 `workstation/channel/envelope.mjs`。

## 只能在真 Mac 上验证

- `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh` 在 macOS 14/15 的 `/bin/sh`（bash 3.2）下完整跑通；装好的应用首次打开不弹 Gatekeeper，`xattr -l /Applications/Polyforge.app` 没有 `com.apple.quarantine`。
- `/usr/bin/openssl version` 与脚本输出：LibreSSL 时应显示「未校验签名」，装有 OpenSSL 3 并在 PATH 前面时应显示「Ed25519 签名有效」。
- 真实 `ditto`、`codesign --verify --deep --strict`（ad-hoc 包）、`pgrep -x Polyforge`、`osascript -e 'quit app "Polyforge"'`（应用正在运行、本机主机在跑时）。
- 大陆网络下 10 连接的实际速度；下载中 Ctrl-C 后重跑能续传。
- `/Applications` 由管理员账户和普通账户分别运行；普通账户应提示 `PF_APP_DIR=~/Applications`。
