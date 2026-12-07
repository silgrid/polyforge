# 真机测试

本文适用于 owner 在自己的 Mac、Android 手机、iPhone 和远程 Linux 主机上验收一个版本，说明怎么拿到构建、怎么安装、每次发版查哪些项、出问题时收集什么、发回什么。自动化测试和失败证据见 [client/README.md](client/README.md) 的「失败证据」「页面启动标记」两节。

## 1. 规则

- **真机只做覆盖安装。** Android 用 `adb install -r` 或在手机上直接打开 APK 安装；Mac 用 `install-mac.sh`。不经 owner 同意，不 `pm clear`、不卸载、不导出或拷贝凭据（设备凭据、Keystore、Cookie、主机密钥、Tailscale 节点状态）。
- **会清数据的测试只在一次性环境里跑**，包括仪器测试、S0 自检的破坏性步骤、撤销凭据、重置配对：用 Redroid 容器 `pf286-*-redroid*`、模拟器，或数据可以丢弃的测试主机。owner 正在用的主机不能拿来做这些测试，例如 `pf-station-f9cd172c5b61d1a3128ca1ce-station-1`。
- **正式签名的 APK 与 debug 签名不同**，第一次从 debug 换到正式签名时必须先卸载，这一步会丢失手机上的配对，需要先告诉 owner。
- 回传材料里不放密码、主机密钥、Token、登录链接或配对码。诊断内容本身已经去掉这些，但截图里也可能拍到，发之前看一眼。

## 2. 拿到构建

| 来源 | 地址 | 说明 |
|---|---|---|
| 主页「开发版」 | https://polyforge.silgrid.ai | 显示当前版本、大小、sha256 和文件名；按钮使用下面的固定地址 |
| 固定的最新版地址 | `https://dl.polyforge.silgrid.ai/channels/dev/mac/latest`（zip）、`…/dev/mac/latest.dmg`（DMG，dev.28 起）、`…/dev/android/latest`、`…/dev/installer/latest`、`…/dev/base/amd64/latest` | 302 跳转到 dev 频道签名清单当前指向的带版本文件。stable 频道还没有上线，返回 404 |
| 核对页 | 主页的 `/verify/` | 列出带版本的文件链接和 sha256 |
| lane 内测包 | 由主会话发给 owner，附 sha256 和本次的检查单 | 例如 Android debug APK；只按附带的检查单测试 |

每次发版，主会话会给出发布说明和本次检查单（按第 4 节的模板填写），并标明本次版本号 `X`、上一个版本 `X-1`，以及哪些项只是重测。

## 3. 安装

| 设备 | 做法 | 预期 |
|---|---|---|
| Mac（Apple 芯片） | 终端执行 `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh \| sh`。应用不在 `/Applications` 时加 `PF_APP_DIR=~/Applications`，不要用 sudo | 先打印版本、频道、字节数和签名行（macOS 自带 LibreSSL 时提示未校验 Ed25519 签名，信任依据是 HTTPS 和脚本里钉住的 sha256，这属正常），然后下载、退出旧应用、装入并打开。应用内菜单「检查更新…」有新版本时，会给出同一条命令 |
| Android | 主页下载 APK（或用固定地址），直接打开安装，覆盖之前的版本；电脑上可用 `adb install -r <apk>` | 签名证书与之前的版本相同时可以直接覆盖，并保留已配对的主机、设备凭据和内置 Tailscale 节点 |
| iPhone（PWA，上线后适用） | ① 在 iPhone 上安装官方 Tailscale App，用与主机相同的账号登录同一个 tailnet；② 用系统相机扫主机设置页「对外访问」里的网址二维码，或在 Safari 中打开 `https://<主机>.ts.net/app/`；③ 登录后，在 Safari 的分享菜单里选「添加到主屏幕」 | 从主屏幕打开时是独立窗口（没有 Safari 地址栏），登录状态保持 |
| 远程 Linux 主机 | 页面上的「更新」按钮更新 Bundle。镜像升级在「设置 → 主机 → 镜像版本 → 检查更新」：有 SSH 目标时可以一键升级；否则按页面给出的命令执行（下载安装包、`sha256sum -c`、`install-workstation.sh --upgrade`） | `--upgrade` 退出码为 0；退出码 10 表示新镜像没能起来，已经自动回到上一个镜像 |

## 4. 每次发版的检查单（模板）

复制下表，删去本次不涉及的行。「发回」一列说明要附上的材料，每一项都需要标明「通过」或「不通过」。

| # | 设备 | 做什么 | 预期 | 发回 |
|---|---|---|---|---|
| M1 | Mac | 从 `X-1` 用 `install-mac.sh` 升级到 `X` | 终端输出显示 `X` 和签名行；首次启动时会话、工作空间、AIHub 数据都还在；需要重新登录时会有说明 | 终端完整输出；首启后的会话数、AIHub 是否在运行 |
| M2 | Mac | 菜单「检查更新…」；「新建 Docker 主机」（只看命令，不安装） | 「已是最新版本（X）」；命令里是 `…/channels/dev/installer/…-X.tar.gz` 和对应的 sha256 | 两张截图 |
| M3 | Mac | 开着本机页面（再开一台远程主机页面更好），分别用红色按钮、⌘W、⌘Q 退出应用（每种一次，退出后重新打开） | 三种都一样：窗口里显示「正在保存本机现场…」和已等待的秒数（开过远程主机时另有一行「远程主机只断开连接，不会停止。」），本机停好后应用完全退出，程序坞里不再有 Polyforge；不再出现「本机已停止」页面；重新打开后本机直接起来，会话与数据都在；远程主机一直在线 | 三种方式各自的退出用时；框的截图 |
| M4 | Mac | 左上角版本弹窗、设置 → 主机（Bundle 版本、镜像版本、检查更新） | 版本号是 `X`，检查更新的结论与发布说明一致 | 截图 |
| M5 | Mac | 应用不带主机镜像（dev.31 起）：首次启动（从 dev.30 升级上来，或删掉 `~/Library/Application Support/polyforge-client/host-base/` 后）；再断网删掉 `host-base/` 启动一次 | 启动页第 2 步「准备主机镜像」显示下载进度，下完后正常进入主机，会话与数据都在；断网时停在第 2 步并说明首次启动需要联网、联网后点「重试」接着下载 | 两张截图；`host-base/` 的文件列表 |
| M6 | Mac | 频道有更高 base level / 启动器或安全修复的 arm64 镜像时：设置 → 主机 → 此主机「检查镜像更新」→「升级镜像」 | 确认框三条要点；页面顶部显示下载与重启进度，本机重启后页面自动刷新并提示「本机镜像已升级到 …」；新镜像起不来时提示已回到上一镜像 | 截图；`host-image.json` 内容 |
| M7 | Mac | 本机主机里起一个开发服务器（如 `vite --base /preview/5173/`）：底栏「端口」点一行；会话回复里的 `/preview/5173/` 单击、⌘ 点击；在开发页里打开开发者工具（或往页面里加一段脚本）执行 `typeof parent.polyforgeClient`、`typeof top.polyforgeLocalWorkstation` | 点一行和单击都在当前窗格开「网页」标签，页面正常加载、热更新可用，切到别的标签再切回不重载，刷新主机页后标签还在；⌘ 点击开「端口」预览窗口；两条脚本得到 `"undefined"` 或报跨源错误（拿不到） | 网页标签与两条脚本结果的截图 |
| L1 | Linux 主机 | 在页面上把 Bundle 更新到 `X` | 页面显示进度，服务重启后自动重连并刷新到 `X` | 版本弹窗截图；失败时附页面提示原文 |
| L2 | Linux 主机 | 镜像升级（本次有新镜像时） | 确认框列出会保留和会丢失的内容；`--upgrade` 退出码为 0，主机页恢复 | 完整输出和退出码 |
| L3 | Linux 主机 | 已装一台主机的服务器上，Mac 应用「添加远程主机 › 新建 Docker 主机」用另一个名称再加一台（先不改端口）；装好后在同一个浏览器里分别登录两台 | 数据目录变成 `~/polyforge/<新名称>/data`；预检说端口已被另一台主机使用，并给出「改用 N」，点了重新预检通过；两台并存；同一浏览器里两台都保持登录，互不顶掉 | 预检和完成两张截图；两台的地址 |
| A1 | Android | 覆盖安装 `X` | 能直接覆盖；主机列表和登录状态都在 | 设置 → 关于里的版本号 |
| A2 | Android | 扫码添加主机（电脑上「设置 → 对外访问 → 手机 → 添加手机」） | 确认页显示 `https://<主机>.ts.net`；添加后主机页已登录；主机的设备列表里出现这台手机 | 不通过时附「复制诊断」 |
| A3 | Android | 在主机页打开会话 | 内容实时更新 | 同上 |
| A4 | Android | 主机页打开时把 App 放到后台超过 60 秒再切回；在 Wi-Fi 和蜂窝之间切换 | 先显示「重连中…」，几秒内自动重新加载，登录状态保持 | 大约用时；不通过时附「复制诊断」 |
| A5 | Android | 强行停止 App 后重新打开；退出 Tailscale 登录后回到主机 | 直接进入上次打开的主机；退出登录后被「需要登录 Tailscale」挡住，登录后自动继续 | 同上 |
| A6 | Android | 电脑上更新主机时，手机一直开着主机页 | 切换期间可能提示主机正在重连，但不会出现「账号不一致」；之后自动恢复，或手动重新加载后恢复 | 提示原文截图和持续时长 |
| A7 | Android | 直连 IP 的 HTTPS 主机（0.3.0-dev.31 或更新的安装包装的，或用它 `--upgrade` 过）：电脑上用 `https://<IP>:<端口>` 打开主机页，「设置 › 主机 › 对外访问 › 手机 → 添加手机」，App 扫码 | 码下方「主机证书」显示指纹；App 确认页写「这台主机用它自己签发的 HTTPS 证书……（指纹前 8 组）」，与电脑上的前 8 组相同；添加后主机页正常打开，会话实时更新，文件能下载保存 | 两边指纹的截图；不通过时附「复制诊断」 |
| A8 | Android | 同一主机：App 设置 → 主机证书 →「移除信任」，再打开这台主机；然后重新扫码 | 列表里有这台主机和指纹；移除后打开被拒绝，提示重新扫码配对或改用 ts.net 地址；重新扫码后恢复 | 提示原文截图 |
| A9 | Android | 只在一次性测试主机上（会换掉主机的 CA）：删掉 Caddy 的 CA 卷并重启 Caddy，再在 App 里打开这台主机 | 被拒绝，提示「主机的 HTTPS 证书换了，和配对时的不一样……」；在主机上重新生成二维码扫码后恢复 | 提示原文截图 |
| A10 | Android | 主机列表（内置 Tailscale 已连接）：App 放到后台超过「设置 → 后台」的时间再切回主机列表；在 Wi-Fi 和蜂窝之间切换；ts.net 主机的「⋯ › 刷新状态」 | 能打开的主机最终显示「在线」（中间可能短暂显示「检查中…」），不会停在「离线 · 连不上主机」；刷新时先显示「检查中…」再给出结果 | 截图；不通过时附「复制诊断」 |
| A11 | Android | 同一台服务器上两台主机（同一 IP、不同端口，0.3.0-dev.31 或更新）都已添加：在主机页的主机切换里 A → B → A 来回切 | 每次直接打开、已登录，加载页不再出现「登录主机」这一步 | 不通过时附「复制诊断」 |
| A12 | Android | 在主机页打开一个预览（会话里的 `/preview/<端口>/` 链接或「预览」列表）；ts.net 主机经内置 Tailscale 也试一次 | 预览在 App 内打开、已登录，不跳到 Chrome，也不要求再登录；返回键回到主机页，主机页保持原样 | 截图 |
| A13 | Android | 主机正在重新连接 Tailscale 时（例如电脑上刚改过「对外访问」）看主机列表 | 行上先显示「离线 · 主机正在重新连接，稍后自动恢复」，主机恢复后自动变成「在线」，不用手动刷新 | 截图；不通过时附「复制诊断」 |
| A14 | Android | 在主机页依次打开会话、工单（点一张，再点一个待答问题）、工作流（点一个）、AIHub（运行态势、我的工单，点一张）、记忆、文件（点一个文件）、设置 | 每页第一条内容在屏幕上半部，上方最多两行按钮；会话的标题在顶栏、没有标签栏，顶栏没有主题按钮；抽屉里没有工作空间的「⋯」和「添加工作空间」；文件没有「编辑」；AIHub 只有运行态势和我的工单；设置里没有使用偏好、开发环境、项目、用户、工作空间（polyforge#318） | 每页一张截图 |
| I1 | iPhone | 按第 3 节添加到主屏幕后打开，查看会话列表并打开一个会话 | 页面正常，状态栏和底部安全区域不遮挡内容，输入框不会被键盘挡住 | 截图 |
| P1 | 所有设备 | 打开主机页时留意有没有出现「Polyforge 页面无法启动」 | 不出现 | 出现时拍下整页（含错误代码），并说明是在哪台设备、哪个地址上 |
| S1 | Apple 芯片 Mac（需要时） | `test-in-image.sh <arm64 镜像> --host` | 门禁全部通过 | 完整输出（或 `failing tests:` 那一段）和退出码 |

lane 的专项检查单（例如 `AND3/phone-checklist.md`）只需要在表后追加行，编号沿用设备前缀。

## 5. 收集诊断

| 来源 | 怎么取 |
|---|---|
| Android App | 设置 → 关于 →「复制诊断」，主机页打不开时错误页上也有这个入口。内容包括连接记录、网络状态、内置 Tailscale 的计数和最近的节点日志，不含凭据、Cookie 和登录链接。复制后直接粘贴到消息里。调试版另有「S0 自检」→ Copy JSON，只在说明要求时才做 |
| 主机页「调试」 | 桌面顶栏「调试」图标，或手机「设置 › 主机 › 调试」→「复制 JSON」，直接粘贴到消息里；不含会话内容、路径、地址和凭据。顺带记下「本页面 › 协议」一栏（iPhone 应用、Android 应用、经 tailnet 打开的手机浏览器各一次），用来确认是 http/1.1（每个源 6 个连接）还是 h2 |
| 主机页「页面无法启动」 | 页面上的信息和「错误代码」（`asset-load`、`boot-error`、`render`）。代码含义见 client/README「页面启动标记」 |
| Mac 应用 | 在终端里启动应用，让它的输出写进文件：`/Applications/Polyforge.app/Contents/MacOS/Polyforge > ~/polyforge-app.log 2>&1`（复现问题后退出应用）。崩溃报告在 `~/Library/Logs/DiagnosticReports/` 里以 `Polyforge` 开头的文件。安装问题发 `install-mac.sh` 的终端完整输出 |
| Mac 本机主机 | `D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"`，然后执行 `"$D" --context kiri logs --tail 500 polyforge-kiri-workstation > ~/polyforge-host.log 2>&1`；需要 Bundle 状态时再执行 `"$D" --context kiri exec polyforge-kiri-workstation node /opt/polyforge/bootstrap/bundle.mjs check` |
| 远程 Linux 主机 | `station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)`，然后执行 `docker logs --tail 500 "$station" > polyforge-host.log 2>&1`；`$project` 的取法见 [workstation/README.md](workstation/README.md)「重装、停机与故障」 |
| 浏览器（电脑） | 开发者工具 → Console 截图，或在 Console 里右键「Save as…」导出 |

## 6. 发回什么

每次验收发一条消息，内容依次是：

1. 版本：`X`，设备（Mac 型号和 macOS 版本、Android 机型和系统版本、iPhone 机型和 iOS 版本），主机类型（Mac 本机 / Linux）。
2. 检查单：每一行的编号、通过或不通过。
3. 不通过的每一项：做了什么、看到的提示原文（截图或复制的文字）、大约发生时间（便于对日志），以及第 5 节对应来源的诊断。
4. 安装、升级类的项目：终端完整输出和退出码。
