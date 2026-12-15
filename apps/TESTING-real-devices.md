# 真机测试

本文适用于 owner 在自己的 Mac、Linux 桌面、WSL2、Android 手机、iPhone 和远程 Linux 主机上验收一个版本，说明怎么拿到构建、怎么安装、每次发版查哪些项、出问题时收集什么、发回什么。主机是原生的（systemd 服务或 Mac 应用拉起的进程，不再有容器和镜像）。Linux 上的主机生命周期由发版的 host-smoke 在一次性 systemd 容器里自动验过（root 与 sudo 账户）；Mac 本机主机、Linux 客户端的桌面和 WSL2 不在门禁里，每次发版按本文走一遍，没有设备的项写明「待 owner 实测」，不拿交叉构建或 Linux 夹具代替。自动化测试和失败证据见 [desktop/README.md](desktop/README.md) 的「失败证据」「页面启动标记」两节。

## 1. 规则

- **真机只做覆盖安装。** Android 用 `adb install -r` 或在手机上直接打开 APK 安装；Mac 用 `install-mac.sh`。不经 owner 同意，不 `pm clear`、不卸载、不导出或拷贝凭据（设备凭据、Keystore、Cookie、主机密钥、Tailscale 节点状态）。
- **会清数据的测试只在一次性环境里跑**，包括仪器测试、S0 自检的破坏性步骤、撤销凭据、重置配对：用 Redroid 容器 `pf286-*-redroid*`、模拟器，或数据可以丢弃的测试主机。owner 正在用的主机不能拿来做这些测试，例如 `pf-station-f9cd172c5b61d1a3128ca1ce-station-1`。
- **正式签名的 APK 与 debug 签名不同**，第一次从 debug 换到正式签名时必须先卸载，这一步会丢失手机上的配对，需要先告诉 owner。
- 回传材料里不放密码、主机密钥、Token、登录链接或配对码。诊断内容本身已经去掉这些，但截图里也可能拍到，发之前看一眼。

## 2. 拿到构建

| 来源 | 地址 | 说明 |
|---|---|---|
| 主页下载区 | https://polyforge.silgrid.ai | 正式版、预览版两个频道各一栏（默认预览版 rc），每栏取本频道和更稳定频道里最新的客户端：Mac（DMG 与 zip）、Linux 客户端（tar.gz）、Android（APK）；一行安装命令 `install-mac.sh` 装预览版，`install-mac-<频道>.sh` 装指定频道 |
| 固定的最新版地址 | `https://dl.polyforge.silgrid.ai/channels/<频道>/mac/latest`（zip）、`…/mac/latest.dmg`、`…/linux-client/linux-amd64/latest`、`…/android/latest`，频道是 `release`、`rc` | 302 跳转到该频道签名清单当前指向的带版本文件；频道还没有这一项时返回 404 |
| 主机 Bundle | 不单独下载：客户端从频道取 `bundle/<平台>/manifest.json`（linux-amd64、linux-arm64、darwin-arm64），验签后经 SSH（远程 Linux）或在本机（Mac）安装 | — |
| 核对页 | 主页的 `/verify/` | 列出带版本的文件链接和 sha256 |
| lane 内测包 | 由主会话发给 owner，附 sha256 和本次的检查单 | 例如 Android debug APK、开发版主机包；只按附带的检查单测试 |

每次发版，主会话会给出发布说明和本次检查单（按第 4 节的模板填写），并标明本次版本号 `X`、上一个版本 `X-1`，以及哪些项只是重测。

## 3. 安装

| 设备 | 做法 | 预期 |
|---|---|---|
| Mac（Apple 芯片） | 终端执行 `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh \| sh`，或主页下载 DMG 拖进「应用程序」。应用不在 `/Applications` 时加 `PF_APP_DIR=~/Applications`，不要用 sudo | 先打印版本、频道、字节数和签名行，然后下载、退出旧应用、装入并打开。本机主机由应用拉起（原生进程，不用容器） |
| Linux 桌面（amd64） | 主页下载 Linux 版 tar.gz，解压到 `~/.local/lib/polyforge-client/`，把其中的 `polyforge-client.desktop` 放进 `~/.local/share/applications/` | 从应用菜单打开。Ubuntu 23.10 起限制非特权用户命名空间时，第一次打开会提示一条 `sudo install … /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r …` 命令，执行后再打开 |
| WSL2 | `/etc/wsl.conf` 的 `[boot]` 段写 `systemd=true`，`wsl --shutdown` 后重开；然后从 Mac 或 Linux 客户端「添加远程主机」经 SSH 安装原生主机 | 预检的 systemd 一项通过；装好后三个服务（tailscale 节点、AIHub、station）在 `systemctl` 里是 active |
| Android | 主页下载 APK（或用固定地址），直接打开安装，覆盖之前的版本；电脑上可用 `adb install -r <apk>` | 签名证书与之前的版本相同时可以直接覆盖，并保留已配对的主机、设备凭据和内置 Tailscale 节点 |
| iPhone（PWA） | ① 安装官方 Tailscale App，用与主机相同的账号登录同一个 tailnet；② 用系统相机扫主机设置页「对外访问」里的网址二维码，或在 Safari 中打开 `https://<主机>.ts.net/app/`；③ 登录后，在 Safari 的分享菜单里选「添加到主屏幕」 | 从主屏幕打开时是独立窗口（没有 Safari 地址栏），登录状态保持 |
| 远程 Linux 主机 | 首装在「添加远程主机」：服务器不需要任何手工准备（不装 Tailscale），主机带着自己的 Tailscale 节点安装，对话框里批准一次登录链接；升级、回滚、卸载在客户端「设置 › 主机」里（经 SSH 运行主机包里的操作脚本） | 操作中断（断网、关客户端）后重新打开客户端会接着做完或回到原版本 |

## 4. 每次发版的检查单（模板）

复制下表，删去本次不涉及的行。「发回」一列说明要附上的材料，每一项都需要标明「通过」或「不通过」。

| # | 设备 | 做什么 | 预期 | 发回 |
|---|---|---|---|---|
| M1 | Mac | 第一次换到原生主机前：在旧版应用里按升级指南先导出数据；然后用 `install-mac.sh` 装 `X` | 导出包生成；新应用首次启动拉起原生本机主机，导入后会话、工作空间、AIHub 数据都在 | 终端完整输出；导入后的会话数、AIHub 是否在运行 |
| M2 | Mac | 首次启动时 macOS 的权限弹窗（TCC：文件夹访问、网络、通知）逐个处理；选一个工作空间目录 | 每个弹窗说明清楚；拒绝后应用给出去「系统设置」打开的提示，不崩溃；选目录后工作空间可读写 | 弹窗与提示截图 |
| M3 | Mac | 菜单栏图标：「打开 Polyforge」「停止本机并退出」「退出 Polyforge（本机继续运行）」各一次 | 状态行与实际一致；「继续运行」后手机（Tailscale）仍能打开本机；「停止本机并退出」后本机进程退出、端口释放 | 菜单截图；`ps -A -o pid=,args= \| grep -E 'station|aihub'` 输出 |
| M4 | Mac | 打开「登录 Mac 时自动打开 Polyforge 并启动本机」，注销再登录（或重启 Mac） | 需要批准时提示去「系统设置 › 通用 › 登录项」；批准后登录时本机自动起来 | 截图；是否弹了窗口 |
| M5 | Mac | 本机在跑时合上盖子几分钟再唤醒；有会话在跑时看「防睡眠」 | 有任务在跑时 Mac 不进入睡眠（或按设置）；唤醒后本机几秒内恢复，手机自动重连，会话还在 | 大约恢复用时；`pmset -g assertions` 里 Polyforge 的一行 |
| M6 | Mac | 设置 › 主机 › 此主机：升级到频道的 `X`，再手动回滚到 `X-1`，再升级回来 | 每一步显示进度，结束后版本号对；回滚后会话与 AIHub 数据回到升级前；升级到坏版本（如有测试包）时自动回到原版本 | 每步截图；失败时附页面提示原文 |
| M7 | Mac | 左上角版本弹窗、设置 › 主机（Bundle 版本、检查更新）、菜单「检查更新…」 | 版本号是 `X`，检查更新的结论与发布说明一致 | 截图 |
| M8 | Mac | 开着本机页面（再开一台远程主机页面更好），分别用红色按钮、⌘W、⌘Q 退出应用 | 三种都一样：本机停好后应用完全退出；远程主机一直在线；重新打开后本机直接起来，会话与数据都在 | 三种方式的退出用时 |
| M9 | Mac | 本机主机里起一个开发服务器（如 `vite --base /preview/5173/`）：底栏「端口」点一行；会话回复里的 `/preview/5173/` 单击、⌘ 点击 | 在当前窗格开「网页」标签，页面正常加载、热更新可用；⌘ 点击开「端口」预览窗口 | 截图 |
| X1 | Linux 桌面 | 按第 3 节安装；在限制命名空间的 Ubuntu 上第一次打开 | 提示 AppArmor 命令且不启动；执行命令后正常打开，没有 sandbox 报错；设置 › 主机 › 健康检查「此电脑的应用沙盒」为正常 | 提示与健康检查截图；`journalctl --user -n 50` 里与 polyforge-client 相关的行 |
| X2 | Linux 桌面 | 用 Linux 客户端「添加远程主机」经 SSH 首装一台原生主机（root 或带 sudo 的普通账户各一次），再升级、回滚、保留数据卸载 | 与 Mac 客户端一致；首装中出现主机节点的登录链接，浏览器批准后继续；普通账户只在首装和卸载时问一次 sudo 密码；卸载后数据目录还在，重装后数据回来 | 每步截图 |
| W1 | WSL2 | 按第 3 节开启 systemd 后，从客户端经 SSH 首装原生主机 | 预检全部通过；三个服务 active；页面能打开 | 预检截图；`systemctl status polyforge-tailscale polyforge-aihub polyforge-station` 输出 |
| W2 | WSL2 | `wsl --shutdown` 后重开 WSL，再打开主机页 | 三个服务随 systemd 自动起来，会话与数据都在 | 大约恢复用时 |
| L1 | Linux 主机 | 客户端里把主机升级到 `X`；之后手动回滚一次 | 升级显示进度，服务（含 tailscale 节点单元）重启后自动重连并刷新到 `X`；回滚回到 `X-1` 且数据回到升级前 | 版本弹窗截图；失败时附页面提示原文 |
| L2 | Linux 主机 | 升级途中断开客户端（关应用或断网）再重新打开 | 客户端接着显示进度，最后是成功或已回到原版本，不会两边都不在 | 截图 |
| L3 | Linux 主机 | 在一台没装 Tailscale 的干净服务器上经 root SSH 首装：全程不在服务器上执行手工命令，批准对话框里的登录链接后等安装进入 `committed`，再用 `https://<节点>.ts.net` 打开并登录 | 界面出现登录链接；批准后安装进入 `committed`；页面能登录 | 每步截图；登录链接出现前后的安装进度 |
| L4 | Linux 主机 | 首装前用其它进程占住 30141 和 30142（以及 8420）再安装 | 预检的端口项显示将使用的空闲端口对（AIHub 同理）而不是失败；安装成功，页面和 HTTPS 地址都用新端口 | 预检截图；安装后保存的地址 |
| L5 | Linux 主机 | 服务器已装系统 Tailscale 并配置了 Serve 时按 L3 首装 | 原有系统 Tailscale 的登录和 Serve 配置原样不变；主机页面照常打开 | 首装前后的 `tailscale serve status --json` 各一份 |
| L6 | Linux 主机 | tailnet 未开 HTTPS 证书时首装（或登录） | 客户端给出明确提示和后台 DNS 页的链接；开启后点「重试」就能继续 | 提示原文截图 |
| M10 | Mac | 没装 Tailscale.app 的 Mac：客户端内置节点登录后打开远程主机；切换网络（Wi-Fi 与热点之间）后等它恢复 | 主机页面照常打开；换网络后几秒内自动恢复，不需要重新登录 | 大约恢复用时；设置 › 主机 › Tailscale 节点截图 |
| A1 | Android | 覆盖安装 `X` | 能直接覆盖；主机列表和登录状态都在 | 设置 → 关于里的版本号 |
| A2 | Android | 扫码添加主机（电脑上「设置 → 对外访问 → 手机 → 添加手机」） | 确认页显示 `https://<主机>.ts.net`；添加后主机页已登录；主机的设备列表里出现这台手机 | 不通过时附「复制诊断」 |
| A3 | Android | 在主机页打开会话 | 内容实时更新 | 同上 |
| A4 | Android | 主机页打开时把 App 放到后台超过 60 秒再切回；在 Wi-Fi 和蜂窝之间切换 | 先显示「重连中…」，几秒内自动重新加载，登录状态保持 | 大约用时；不通过时附「复制诊断」 |
| A5 | Android | 强行停止 App 后重新打开；退出 Tailscale 登录后回到主机 | 直接进入上次打开的主机；退出登录后被「需要登录 Tailscale」挡住，登录后自动继续 | 同上 |
| A6 | Android | 电脑上升级主机时，手机一直开着主机页 | 切换期间可能提示主机正在重连，但不会出现「账号不一致」；之后自动恢复，或手动重新加载后恢复 | 提示原文截图和持续时长 |
| A10 | Android | 主机列表（内置 Tailscale 已连接）：App 放到后台超过「设置 → 后台」的时间再切回主机列表；在 Wi-Fi 和蜂窝之间切换；ts.net 主机的「⋯ › 刷新状态」 | 能打开的主机最终显示「在线」，不会停在「离线 · 连不上主机」；刷新时先显示「检查中…」再给出结果 | 截图；不通过时附「复制诊断」 |
| A12 | Android | 在主机页打开一个预览（会话里的 `/preview/<端口>/` 链接或「预览」列表）；ts.net 主机经内置 Tailscale 也试一次 | 预览在 App 内打开、已登录，不跳到 Chrome，也不要求再登录；返回键回到主机页，主机页保持原样 | 截图 |
| A14 | Android | 在主机页依次打开会话、工单、工作流、AIHub、记忆、文件、设置 | 每页第一条内容在屏幕上半部，上方最多两行按钮；会话有标签栏，顶栏不写会话名、主机按钮一直看得见 | 每页一张截图 |
| A15 | Android | 设置 → 告警通知 开着、允许通知；在一台管理员主机所连的 AIHub 上造一条告警，App 开在前台 | 1–2 分钟内弹出「主机失联 · <机器>」通知；主机恢复心跳后约 1 分钟内，这条通知消失，换成一条不响铃的「已恢复 · …」 | 两条通知的截图和大约用时 |
| A18 | Android（手势导航和三键导航各一次） | 打开一个会话，看输入框下面到屏幕底边；再打开工单页；弹出键盘再收起 | 会话页输入区的底色一直铺到屏幕底边；键盘弹出时输入框紧贴键盘上沿，收起后回到导航栏上方 | 两种导航各一张截图 |
| I1 | iPhone | 按第 3 节添加到主屏幕后打开，查看会话列表并打开一个会话 | 页面正常，状态栏和底部安全区域不遮挡内容，输入框不会被键盘挡住 | 截图 |
| P1 | 所有设备 | 打开主机页时留意有没有出现「Polyforge 页面无法启动」 | 不出现 | 出现时拍下整页（含错误代码），并说明是在哪台设备、哪个地址上 |

lane 的专项检查单只需要在表后追加行，编号沿用设备前缀。

## 5. 收集诊断

| 来源 | 怎么取 |
|---|---|
| Android App | 设置 → 关于 →「复制诊断」，主机页打不开时错误页上也有这个入口。内容包括连接记录、网络状态、内置 Tailscale 的计数和最近的节点日志，不含凭据、Cookie 和登录链接。复制后直接粘贴到消息里。调试版另有「S0 自检」→ Copy JSON，只在说明要求时才做 |
| 主机页「调试」 | 桌面顶栏「调试」图标，或手机「设置 › 主机 › 调试」→「复制 JSON」，直接粘贴到消息里；不含会话内容、路径、地址和凭据。顺带记下「本页面 › 协议」一栏（iPhone 应用、Android 应用、经 tailnet 打开的手机浏览器各一次），用来确认是 http/1.1（每个源 6 个连接）还是 h2 |
| 主机页「页面无法启动」 | 页面上的信息和「错误代码」（`asset-load`、`boot-error`、`render`）。代码含义见 desktop/README「页面启动标记」 |
| Mac 应用 | 在终端里启动应用，让它的输出写进文件：`/Applications/Polyforge.app/Contents/MacOS/Polyforge > ~/polyforge-app.log 2>&1`（复现问题后退出应用）。崩溃报告在 `~/Library/Logs/DiagnosticReports/` 里以 `Polyforge` 开头的文件。安装问题发 `install-mac.sh` 的终端完整输出 |
| Mac 本机主机 | 设置 › 主机 › 健康检查「复制」；主机操作的记录在本机状态目录的 `host/ops/<操作>.jsonl` 与 `host/host-op.last.json`（只有步骤与结果，不含凭据） |
| 远程 Linux 主机、WSL2 | `journalctl -u polyforge-station -u polyforge-aihub -u polyforge-tailscale -n 500 > polyforge-host.log`（普通账户安装用 `sudo`）；主机操作的记录在状态目录（root 安装 `/var/lib/polyforge/station`，普通账户 `~/.local/state/polyforge/station`）的 `host/ops/` 与 `host/host-op.last.json` |
| Linux 客户端 | 在终端里启动：`~/.local/lib/polyforge-client/<版本>/launch.sh > ~/polyforge-client.log 2>&1`，复现后退出 |
| 浏览器（电脑） | 开发者工具 → Console 截图，或在 Console 里右键「Save as…」导出 |

## 6. 发回什么

每次验收发一条消息，内容依次是：

1. 版本：`X`，设备（Mac 型号和 macOS 版本、Linux 发行版与版本、WSL2 的 Windows 版本、Android 机型和系统版本、iPhone 机型和 iOS 版本），主机类型（Mac 本机 / Linux root / Linux 普通账户 / WSL2）。
2. 检查单：每一行的编号、通过或不通过。
3. 不通过的每一项：做了什么、看到的提示原文（截图或复制的文字）、大约发生时间（便于对日志），以及第 5 节对应来源的诊断。
4. 安装、升级类的项目：终端完整输出和退出码。
