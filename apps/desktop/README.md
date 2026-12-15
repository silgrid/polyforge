# Polyforge Client v0.3.0

Electron 安装包提供窗口和启动页：启动页列出本机（Mac 原生本机主机运行时）和已保存的远程主机，也可「连接已有主机」，详见下文「远程主机」。主机在 `/app/` 提供 React 界面，界面和 Pi Web 的 API 共用同一个源（HTTPS 或普通 HTTP）。主机更新界面后，在 Electron 内按 `⌘R`（Linux 按 `Ctrl+R`）刷新即可。

界面状态（主题、使用偏好、窗格与标签、侧栏宽度与开合、侧栏会话过滤、文件树展开、文件标签、数据视图的工作空间，AIHub 页所选的 AIHub、子页和视角）保存在主机的 `/api/client-state`，登录后载入，改动后自动保存；浏览器存储不保存这些状态，所以 Mac 版的内存会话在应用重启后也能恢复。登录前界面使用默认值。

主题默认「跟随系统」（按系统的浅色／深色并随之切换），设置 → 界面 → 外观可改为浅色、雾青或深色。雾青是 Pi Web 的同名配色（`style.css` 的 `[data-theme='mist']`），属浅色方案：`color-scheme`、图表与代码配色、浏览器状态栏颜色都按浅色处理。顶栏的主题按钮是一个图标下拉框（`../../packages/ui/src/kit/ThemeMenu.tsx`；手机顶栏也有，polyforge#409）：按钮只显示当前选择的图标（跟随系统是半边带斜纹的圆「自动」，浅色太阳，雾青水滴，深色月亮），读屏名称和悬停提示是「主题：<当前选择>」；点开后在按钮下方、右边对齐列出与设置 → 界面 → 外观同一份的四项（`ui/theme.ts` 的 `themeChoices`），各带图标和名字，当前项打勾（`menuitemradio`、`aria-checked`）。点一项立即生效并保存，与在设置里选相同；点外面、按 Esc 或焦点离开时关闭（Esc 后焦点回到按钮），↑↓、Home、End 在各项间移动。dev.31 及之前的顶栏按钮只在浅色系与深色之间切换并记下 `lightTheme`，现在不再读写这个值。Mac 应用的窗口底色和安卓应用的系统栏（状态栏、导航栏背后的颜色）也跟着雾青变，系统栏图标深浅按底色对比度选；dev.30 之前的应用仍把雾青按浅色显示，iPhone 应用的系统栏也按浅色。界面框架（侧栏、顶栏、标签、按钮、菜单、设置导航、弹窗头尾）不参与文字选择，`⌘A`／`Ctrl+A` 只选中消息、代码、工具输出、预览和记忆、工单正文；按钮与菜单项用默认箭头光标，只有链接显示手形。新 Mac 应用在 preload 提供 `window.polyforgeClient.windowChrome = { titleBar: 'inset', trafficLights: { width } }` 时，界面在 `<html>` 上标 `data-titlebar="inset"`：顶栏可拖动窗口（其中的控件和弹层仍可点击），窗口左上角为红绿灯留出 `width` 宽的空位（全屏时红绿灯隐藏，空位随之取消，按 `onFullScreenChange` 跟随；全屏时另标 `data-fullscreen`，品牌在整块里居中）；旧应用与浏览器没有这个字段，界面不变。Mac 应用提供 `setThemeSource` 时，界面在载入已保存的主题后及每次更改时把主题选择（system／light／dark，雾青按 light）连同所选配色的 `--canvas` 底色（跟随系统时不带）告诉它，用于窗口底色与下次启动（下次启动的首帧只按浅色／深色，页面载入后换成该底色）。新 Mac 应用另在每个主机页面的主框架提供 `window.polyforgeClient.workstations`（主机列表、切换、添加、重新登录，见「远程主机」）；没有它时（旧应用、浏览器）界面只显示当前主机。

## 页面装配与管理

`src/renderer/App.tsx` 组合导航、中心页、侧栏和对话框；交互状态由 `useDesktop.tsx` 管理，`pages/` 装配会话导航、工作空间目录来源和设置。领域视图见 `../../packages/ui/README.md`。设置的主机、连接与工作空间分段编辑器由 `pages/ConfigSections.tsx` 接收快照和更新操作，仍在原详情页内使用。

在「设置 → AIHub」选中连接，展开「主主机」查看当前主机、将其它主机设为主主机。在「项目」里选项目管理成员和角色。在「用户」里展开「API 密钥」，按标识、用户和项目核对，点「吊销」再「确认吊销」。此处不显示密钥正文。用户页仍要求管理员身份，操作以所选 AIHub 的权限为准。

`App` 从「工作流」打开 `pages/WorkflowPage.tsx`，使用所选工作空间和项目的 `laneClient`。「运行态」读取守卫台账和步骤会话，管家面板通过 `ownerInbox.list` 读取未读消息、用 `ownerInbox.ack` 提交答复。页面只调用已登录的 HTTP 操作，不直接连接主机套接字。

## 构建与验证

```sh
npm ci --include=dev
npm exec -- playwright install chromium --only-shell
npm test
npm run build:web
```

在仓库里，`desktop/` 是根 `package.json` 的 npm workspace：`npm ci` 按仓库根的 `package-lock.json` 把依赖装进根 `node_modules`，仓库根的 `npm run typecheck`、`npm run test:unit` 等同时覆盖 client 和 service。

`npm test` 包含类型检查、协议单元测试和 Playwright 同源测试。`test/mac-dmg.test.ts` 在 Linux 上设了 `PF_DMG_TOOLS`（见下文「macOS Apple Silicon」）才真正生成并读回 DMG，没设时跳过这两项。`npm run build:web` 生成工作站发布目录 `out/web/`。Linux 打包与桌面冒烟见下节。`out/web/` 由 Bundle 打包器放进工作站 Bundle 的 `web/`（见 [Bundle 说明](../station/bundle/README.md)），工作站安装见 [安装说明](../station/README.md)。真机（Mac、Android、iPhone）怎么收包、安装、逐项检查和回传诊断，见 [真机测试](../TESTING-real-devices.md)。

应用图标的唯一来源是 `../brand/` 的两张母版（owner 2026-12-04：`icon-master.svg`，32 px 及以下用只有竖线和圆环的 `icon-small.svg`）。Mac 的 `assets/icon.icns`、Linux 的 `assets/linux/`、主机页面的 `src/renderer/pwa/`（清单图标、apple-touch、标签页图标）、Mac 启动页的内联图标，以及 Android、iPhone 和主页的图标，都由 `../brand/generate.mjs` 生成（仓库根运行 `env -u NODE_ENV node apps/brand/generate.mjs`，只用已装的 Playwright Chromium），生成物随提交；改图标只改母版、重跑脚本。侧栏品牌处的 30 px 图标引用 `apps/desktop` 内的生成副本 `src/renderer/pwa/favicon.svg`（与 `icon-small.svg` 逐字节相同；不跨目录引用 `../brand/`，发布的桌面冒烟只复制 `apps/desktop` 构建）。`test/brand-icon.test.ts` 核对文本类生成物与母版一致。

### Linux amd64 桌面客户端

在 Linux x86_64 上从 `apps/desktop` 运行 `npm run package:linux`。它复用 Vite、electron-builder 和已安装的 Electron（版本须与锁定的依赖一致），无需在打包时下载运行时。离线环境可在根目录用缓存执行 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --offline`，再将核对过上游 SHA-256 的对应 `electron-v<版本>-linux-x64.zip` 解到根 `node_modules/electron/dist/`。打包结果是 `release/polyforge-client_<版本>_amd64.tar.gz`，版本取 `package.json`；归档只含一个 `<版本>/`，内有可执行文件 `polyforge-client`、启动脚本 `launch.sh`、AppArmor 配置模板 `polyforge-client.apparmor`、Electron 运行时、`resources/app.asar`、`.desktop` 文件和图标。

以普通桌面账户安装已信任的归档（从本地构建目录执行；下载的包可改用实际路径与版本）：

```sh
version=0.3.0
archive="release/polyforge-client_${version}_amd64.tar.gz"
app_root="$HOME/.local/lib/polyforge-client"
data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
mkdir -p "$app_root" "$data_home/applications" "$data_home/icons/hicolor/256x256/apps" &&
tar -xzf "$archive" -C "$app_root" &&
install -m 644 "$app_root/$version/polyforge-client.png" "$data_home/icons/hicolor/256x256/apps/" &&
install -m 644 "$app_root/$version/polyforge-client.desktop" "$data_home/applications/"
```

从应用菜单打开 Polyforge，或直接运行 `"$app_root/$version/launch.sh"`。需要系统已有的 GTK 和 Electron 运行库，以及支持 Chromium 沙盒的普通用户桌面环境。

Ubuntu 24.04 等默认开着 `kernel.apparmor_restrict_unprivileged_userns=1` 的系统不让普通程序建用户命名空间，Chromium 沙盒起不来。`launch.sh` 在这个开关为 1 且没有 `/etc/apparmor.d/polyforge-client` 时不启动客户端，而是弹窗（有 zenity 或 notify-send 时）并在终端打印一条命令；执行一次后重新打开即可：

```sh
sudo install -m 644 "$app_root/$version/polyforge-client.apparmor" /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client
```

这份配置只允许 `~/.local/lib/polyforge-client/*/polyforge-client` 建用户命名空间，不限制它做别的，换版不用重装。设置 › 主机 › 健康检查的「此电脑的应用沙盒」一行（只在 Linux 客户端里出现）缺这份配置时给出同一条命令。客户端不用 `--no-sandbox`，也不设 SUID 的 `chrome-sandbox`。

换版时退出客户端、解开新版并复制新版的菜单入口和图标；旧版目录可以保留用于手动切回。除上面的 AppArmor 配置外本包不安装系统组件，也没有自动更新。移除时删除复制的菜单入口、图标及不再需要的版本目录（不再用时 `sudo apparmor_parser -R /etc/apparmor.d/polyforge-client && sudo rm /etc/apparmor.d/polyforge-client`）；客户端配置独立保留。

打包冒烟在支持 Chromium 沙盒的非 root 隔离桌面运行：用全新 `HOME`、XDG 路径和 `CLIENT_SESSION_SCRATCH`，在仅允许回环的环境执行 `xvfb-run -a npm run test:desktop`。需要 Xvfb、OpenSSL、`certutil`、GTK 及 Electron 运行库。测试从上述归档解出客户端，使用临时配置和本地 HTTPS 夹具，不连接真实主机。

### 远程 Linux 原生首装

首次打开桌面应用时，启动器的「安装远程 Linux 原生主机」不需要已有连接。填写 SSH 地址、端口和账户；先在服务器上为该账户授权界面显示的客户端公钥。首次连接须与服务器上独立取得的指纹核对；指纹变化时启动器拒绝替换。预检后选择版本：频道版本（客户端所选更新频道加更稳定的频道里、满足 `minClient` 的最新一个，已验签）或该账户 `~/.polyforge/dev-builds/host/` 里的开发版（同名 `.sha256` 给出摘要，不签名），点「安装或修复」并确认。对话框先问节点名（默认取服务器主机名，可改），可选填 Tailscale auth key；安装中主机自带的 Tailscale 节点需要登录时，对话框显示登录链接，在浏览器里批准一次后安装继续（预先给了 auth key 则自动完成）。读不到频道时预检只给一条警告，仍可装开发版。关闭对话框不会停止已启动的主机操作，重新连接同一主机可以查看进度。操作完成后输入主机名称，点「通过 HTTPS 保存并打开」；地址、TLS 或版本校验失败时不保存新连接。「连接已有主机」的地址和密钥表单、已签入主机页的原生管理入口、本机 Kiri 启动均保留。

两个入口共用原生对话框和主进程安装流程。首装桥只接受当前显示的本地启动器的顶层 frame；主机页不能借用这个桥，仍走其现有的来源及可见性门禁。浏览器和步骤 agent 无此入口。启动器限于公钥登录、预检、安装、进度和 HTTPS 打开，不发起升级、回滚、卸载或强制操作。SSH 私钥和读取的主机密钥都留在主进程；进度使用同一脱敏投影，不返回远端原始输出。

普通账户（非 root）安装和卸载各要一次 sudo：对话框里有「sudo 密码」输入框（免密 sudo 可留空），密码随这一次操作经现有 IPC 交给主进程，只写进 `sudo -S` 的标准输入，不保存、不进日志和参数。主进程先用 `sudo -n true` 探测免密；结果分三种：成功、密码错误（提示重输）、其他失败（显示原因，可重试）。首装先以普通账户取包：频道版本由主机自己下载到 `~/.local/lib/polyforge/releases/.dl/<版本>.tar` 并 `sha256sum -c`，开发版就地 `sha256sum -c`，再解包到 `releases/<版本>/`（root 账户同样，路径在 `/opt/polyforge`）；再用这一次 sudo 让 root 把归档复制到 root 私有目录、核对 SHA-256、运行其中的 `hostop root-setup`（写三个 unit、sudoers、固定卸载程序），最后以普通账户脱离会话启动 `hostop install`。sudo 失败时不启动操作；再点「安装或修复」会复用已准备的包。

普通账户升级、回滚和 root 一样：预检列出比当前版本新的开发包和频道版本，有上一版快照时可选择回滚，确认后以本账户启动，不需要 sudo。中途断线后，重新连接时客户端发现主机操作进程已不在，就原样重跑记录的命令（加 `--resume`），由主机端决定是否继续；同一步连续中断 3 次后停下。

卸载（两种账户）：在管理对话框点「检查卸载与 AIHub 数据」（读当前版本、`uname -n` 主机名和 `<状态>/aihub/snapshots/*/manifest.json` 列出的快照），确认后启动 `hostop uninstall`。普通账户的操作停服务后进入等待，界面提示输入 sudo 密码，点「用 sudo 密码继续卸载」运行固定卸载程序 `/var/lib/polyforge/host-admin/uninstall`，再续跑原操作删入口和安装目录。安装目录已删、脚本跑不起来时，客户端直接 `rm -rf` 补完。状态、AIHub 数据、工作空间和主机列表条目保留（主机自带节点的登录状态也留在状态目录里，它的 Serve 映射不单独关闭）。勾选「同时删除数据」并输入与主机名一致的文字后才可点「卸载并删除数据」，它加 `--delete-data`：hostop 先让主机节点退出登录，再在 `committed` 之后最后删 `<状态>`；被打断在两者之间时，客户端查进度看到 `committed` 就 `rm -rf <状态>`，`<状态>` 已不在即视为完成；工作空间永不删。同一处给内置 AIHub 的三个操作（`hostop aihub-restore --snapshot <名>`、`aihub-delete`、`aihub-clear`，用当前版本的包，不用 sudo）：「从快照恢复」选一份快照；「删除 AIHub 数据」「清空隔离区」要先输入主机名。三者都再经应用的确认框，等主机空闲时同样可「强制继续」「取消主机操作」。

频道目录（`src/main/native-host-catalogue.ts`，只在主进程）读 `channels/<频道>/bundle/<平台>/manifest.json`（`release` 只查自身，`rc` 也查 `release`；404 跳过），验 Ed25519 签名，取满足 `minClient` 的最新版本；归档在同目录的 `<版本>/polyforge-host-<版本>-<平台>.tar`。版本兼容见主机的 `.release.json` / `/api/version` 里的 `minClient` 与客户端的 `NATIVE_MIN_HOST`：客户端太旧提示「请先更新客户端」，主机太旧提示「请先升级主机」。

首装的浏览器夹具为 `test/native-first-use.spec.ts`。在 Linux 上构建桌面客户端后，可用本地 Electron 和 Xvfb 运行 `CLIENT_FIXTURE_ELECTRON=/path/to/electron ../../tools/netns-run.sh xvfb-run -a node test/native-first-use-electron.mjs`（在 `apps/desktop`，使用隔离 HOME）。该夹具使用全新应用配置和回环服务，不执行远端命令。

### 内置 Tailscale 节点

桌面应用自带一个 Tailscale 节点（`apps/desktop/tsnode`，复用安卓 tsbridge 的 tsnet 核心，封进应用的 `Resources/tsnode`）：主进程的监督器（`main/tsnode.ts`）在应用就绪后把它作为辅助进程拉起、崩溃自动重启（重启后重新宣布本地代理地址，主机分区重新准备）、应用退出时停止。不再要求安装 Tailscale.app；已装的 Tailscale 不受影响，只是在 tailnet 里多出一台设备。远程主机的 `*.ts.net` 页面分区都从它走（`host-proxy.ts` 的 `tailnet` 模式由来源推导，不进用户保存的代理设置）：分区指向它的本地代理，代理只听 `127.0.0.1`、每次启动随机生成 Basic 凭据、目标地址按打开过的主机登记白名单；TLS 仍由 Chromium 端到端校验。

第一次打开 tailnet 上的主机、或远程安装需要它时，节点未登录就弹「登录 Tailscale」对话框，登录链接交给系统浏览器，节点进入 Running 后自动继续。节点的状态（账号、tailnet、密钥过期时间）和登录、退出登录在 设置 › 主机 › Tailscale 节点（`SettingsTailscale.tsx`；仅桌面应用有这座桥，浏览器和手机应用显示「此应用没有内置 Tailscale 节点」）。节点状态目录在应用数据目录下的 `tsnode/`。测试：`test/tsnode.test.ts`、`test/tsnode-login-main.cjs`、`test/settings-health.spec.ts`。

### 原生主机更新卡片

主机页面（桌面客户端里）打开时和之后每 5 分钟，经该主机保存的 SSH 目标在后台准备更新：取主机开发版目录和频道里比当前版本新的最新一个（上一次以 rolled-back 结束的同版本同摘要不再提示），在主机上取包解包，写 `<状态>/host/prepared.json`：

```json
{"v":1,"version":"0.3.0-rc.6","source":{"type":"channel","channel":"rc","sha256":"…"},"release":"/opt/polyforge/releases/0.3.0-rc.6"}
```

开发版的 `source` 是 `{"type":"dev","sha256":"…"}`。它不是锁：任何操作都能直接开始，下一次准备直接覆盖它，并删掉上一份没点的版本（当前、上一版本和操作记录里提到的除外）；版本不比当前新、或 release 的来源对不上时视为没有。左下角 `NativeHostUpdateCard` 显示「主机有新版本 X（频道/开发版），点击更新」；点击后经应用确认启动 `hostop upgrade`，卡片每 2 s 查询一次，进度条按步骤前进，验证一段显示倒计时；页面重载后会接着显示进行中的升级。「稍后」只隐藏到下一个版本。

隔离夹具：`env -u NODE_ENV npm run test:browser -w polyforge-client -- --config=test/native-host-update-card.config.ts`（只在环回地址服务单页，不启动主机和桌面桥）。

### Playwright 并行

`test/package.json` 只将测试目录标为 ES 模块，让 Playwright 按 ESM 加载站点夹具及使用 `import.meta` 的工作区依赖，不改变 Electron 入口的模块格式。

`npm run test:browser` 默认多个 worker 并行（dev.31 起）。spec 会改 fixture 服务器的状态（`/__fixture/reset`、`/__fixture/emit` 等），所以每个 worker 独占一路：第 i 路有自己的 fixture 服务器，端口是基准端口加 20·i（基准端口为 `CLIENT_FIXTURE_PORT`，默认 31866）；spec 自己起的服务（pwa-host +1、connection-offline +7、session-reply-replay +8、engine-down +11、debug-pool +13、pool-hint +14 与 +15）都落在本路的 20 个端口之内；`test/playwright-slots.test.ts`（test:unit）检查每个这样的偏移都小于 20，越界就红。worker 里的 `CLIENT_FIXTURE_PORT` 就是本路端口。

- worker 数取 `CLIENT_BROWSER_WORKERS`；不设时取本机空闲核数（核数减 1 分钟负载）的四分之一，限在 1–8。fixture 服务器按这个数启动，所以命令行的 `--workers` 只能调小；要串行跑，设 `CLIENT_BROWSER_WORKERS=1`。
- 渲染层只由第 0 路的服务器构建一次（`.cache/browser-fixture-<基准端口>/`），其余各路服务同一份文件。
- Playwright 的项目名为 `<设备>-ui-<领域>`。全量默认跑所有分片；在仓库根运行 `npm run test:browser -- --project='*-ui-session'` 可只跑会话领域，`--project='desktop-ui-*'` 只跑桌面项目。`playwright.config.ts` 按文件归到一个领域，跨领域外壳和基础组件归 `kit`；`test/phone-widths.test.ts` 用真实列表核对每个 spec 都在且不跨片。
- `mobile-*.spec.ts` 的视口几何、溢出、列数、触控尺寸等断言在 360／390／412 三个手机项目里跑；不依赖宽度的状态测试只在 390 跑。`playwright.config.ts` 的 `phoneOnceSpecs` 是整文件无宽度断言的名单，混合文件中只在 390 跑的测试标题带 `@phone-390-only`；`test/phone-widths.test.ts` 用 Playwright `--list` 钉住分配。spec 写固定目录（例如 Vite 的依赖缓存）时，目录名要带上本路序号（`testInfo.parallelIndex`，或 `TEST_PARALLEL_INDEX`）。

### 失败证据

测试失败时，证据统一放在固定位置，不必为了看现场再重跑一次。测试通过时这些文件都不保留。

| 测试 | 位置 | 内容 |
|---|---|---|
| Playwright（`npm run test:browser`） | `--output` 指定的目录（默认 `test-results/`）下每个失败测试一个子目录；同一目录下的 `failure-index.json` 汇总所有失败测试，运行结束时 stderr 打印 `Failure evidence (N): <路径>` | `trace.zip`（`npx playwright show-trace <目录>/trace.zip`，含每一步操作、DOM 快照、网络和控制台）、`test-failed-*.png`、`video.webm`、`error-context.md`（页面的无障碍树）、`console.log`（该测试所有浏览器上下文的控制台消息和 page error，从 trace 中提取）、`fixture-server.log`（测试运行期间它所在那一路 fixture 服务器收到的请求） |
| `test:desktop`、`test:e2e:workstation` | `<CLIENT_SESSION_SCRATCH，默认 .cache>/evidence/<冒烟名>/`，冒烟名为 `desktop-smoke`、`workstation-e2e`；设置 `CLIENT_SMOKE_EVIDENCE` 时直接用这个目录。每次运行先清空该目录；失败时 stderr 打印 `FAIL evidence: <目录>` | `failure.txt`（错误和堆栈）、`log.txt`（被监视页面的控制台消息、page error、Electron 主进程 stdout/stderr，以及 workstation-e2e 中 station 服务的输出）、每个仍打开的页面一张 `<标签>-N.png`、`index.json`（页面地址、截图文件名和该页的启动标记） |
| 发布工具包的 UI 冒烟（R 的 `lib/smoke/ui-check.mjs`，由 `precheck.sh --ui-host` 运行） | 截图目录下的 `evidence/ui-check/`（截图目录是 precheck 工作目录下的 `ui-check/`） | 同上。脚本从被测版本的 `desktop/test/` 导入 `smoke-evidence.mjs` 和 `boot-marker.mjs` |

实现：`playwright.config.ts`（`trace: 'retain-on-failure'`、`screenshot: 'only-on-failure'`、`video: 'retain-on-failure'`）、`test/failure-evidence-reporter.mjs`（`console.log`、`fixture-server.log`、`failure-index.json`；每一路 fixture 服务器把请求写入自己的 `CLIENT_FIXTURE_LOG`，即 `.cache/browser-fixture-<该路端口>.log`，配置用 `CLIENT_FIXTURE_LOGS` 把各路日志交给报告器，报告器按测试所在的路（`parallelIndex`）切片）、`test/smoke-evidence.mjs`。trace 和视频每个测试都会录，只有失败时才保留；在 `test/session*` 的 107 个用例上实测，耗时从约 130 s 增加到约 155 s（约 +20%，主要来自 trace）。本地快速迭代时可以加 `--trace off`。命令行的 `--reporter` 会替换配置里的报告器，需要保留证据时写成 `--reporter=line,./test/failure-evidence-reporter.mjs`。

### 页面启动标记

主机页面（`/app/`，含 `/app/pair`）启动时只设置一种标记，Playwright 测试、桌面冒烟、R 的 UI 冒烟以及 Android、iPhone 外壳都读这同一个标记来判断页面是否启动成功：

| 状态 | `<html>` 上的属性 | `window.__pfFatal` |
|---|---|---|
| 启动中 | 无 `data-pf-boot`，无 `data-pf-fatal` | 无 |
| 已启动（首屏已渲染） | `data-pf-boot="ready"` | 无 |
| 启动失败 | `data-pf-boot="fatal"`、`data-pf-fatal="<代码>"` | 冻结对象 `{ code, message, at }`（`message` 最长 1000 字，`at` 是 ISO 时间） |

| 代码 | 何时出现 |
|---|---|
| `asset-load` | 首屏渲染前，页面的脚本或样式表（`<script>`，以及 rel 为 stylesheet 或 modulepreload 的 `<link>`）加载失败；`message` 为「无法加载 <地址>」 |
| `boot-error` | 首屏渲染前出现未捕获的异常或未处理的 Promise 拒绝；`message` 为错误信息 |
| `render` | 任何时候，渲染出错导致整页被清空（`main.tsx` 外层的错误边界接住） |

- 失败时还会：在 `window` 上派发 `pf-fatal` 事件（`detail` 与 `window.__pfFatal` 相同）；输出一行 `console.error('[pf-fatal] <代码>: <信息>')`，WebView 的控制台日志和 trace 中都能看到；隐藏 `#root`，显示「Polyforge 页面无法启动」页面，列出信息和错误代码，并提供「重新加载」按钮。这个页面不依赖页面自身的样式表。
- 只有第一次失败生效：后续的失败不会改写代码，也不会再显示一次错误页面。`ready` 只设置一次，不会被取消。首屏渲染之后，单个功能的异常或拒绝不算启动失败（只有 `render` 例外）。
- 正常启动不会设置 `data-pf-fatal`（`test/boot-fatal.spec.ts`、`test/mobile-boot.spec.ts`）。每种失败路径都有对应测试：脚本加载失败、样式表加载失败、启动时抛出异常、启动时未处理的拒绝、首个失败生效、渲染出错（用 Vite 开发服务器加载真实的 `index.html` 和 `main.tsx`，并把 `App.tsx` 换成会抛错的组件）。
- 实现：`src/renderer/boot-guard.js` 是普通脚本（非 module），由 `scripts/vite-boot-guard.mjs` 放在页面 CSP 的 meta 之后、所有资源之前，构建产物为 `assets/boot-guard-<hash>.js`，因此凡是能提供 `assets/` 的服务器（主机、fixture、冒烟）都能直接提供它；`src/renderer/boot-status.tsx` 在首屏提交后报告 ready，并在错误边界中报告 `render`。Electron 的启动页（`src/launcher/`）不设置这个标记。
- 测试端读取：`test/boot-marker.mjs`（`readBoot`、`waitForBoot`、`expectBooted`），`workstation-e2e.mjs` 和 R 的 UI 冒烟都调用了 `expectBooted`。

外壳（Android、iPhone）读取的约定（AND4、TESTA 等 lane 按此实现）：

```js
// 页面加载完成后用 evaluateJavascript / evaluateJavaScript 轮询（建议每 500 ms 一次）
(() => { const d = document.documentElement.dataset;
  return JSON.stringify({ boot: d.pfBoot ?? null, fatal: d.pfFatal ?? null, detail: window.__pfFatal ?? null }); })()
```

- 读到 `fatal` 不为 null 即判定为启动失败，未知代码也按失败处理（以后可能新增代码）。外壳可以在原生层显示错误、提供重试，并把 `detail` 放进「复制诊断」。页面自己的错误页面已经可见，外壳不必再覆盖。
- 读到 `boot: "ready"` 即判定为启动成功，可以停止轮询。
- 两者都没有出现时，只能视为「未知」，不能判为失败：dev.27 之前的主机页面没有这个标记。超时后继续使用外壳原有的白屏检测（例如 `WebShell.kt` 的检测）。
- 也可以在页面里监听 `pf-fatal` 事件，但轮询更简单，并且能覆盖事件在外壳注入监听之前就已触发的情况。

### 按需加载的页面

主脚本只含首屏：会话界面、输入框、会话列表，以及随它一起挂载的运行态、团队消息和终端栏的框架。设置（导航和各页）、工单页、记忆、工作流、AIHub 大盘、文件栏、添加远程主机、调试面板和终端的 xterm 各自是一个分块，第一次打开时才下载（`src/renderer/lazy-view.tsx`）。

- 下载超过 200 ms 时，原位置显示「正在加载…」；设置显示它自己的对话框框架（位置、大小、标题和 ×）。占位的可访问名称与视图本身不同（例如「设置（正在加载）」），按名称找到的总是视图本身。
- 下载失败（断网，或主机已更新、旧分块 404）时，原位置显示「无法加载…」和「重新加载」。浏览器在同一个页面里不会再次请求失败过的模块，所以只能重新加载页面。这类失败不会触发启动标记的 fatal。
- 分块的样式不单独成文件：`scripts/vite-lazy-styles.mjs` 把导入方里的 `import './lazy-styles.ts?of=<视图>'` 换成该视图用到的 CSS，按原先静态导入的位置留在页面唯一的样式表里，层叠顺序不变。新增按需加载的视图时，在导入方原来 import 它的位置写这一行。
- 分块和主脚本一样放在 `assets/` 下、按内容哈希命名，主机的静态服务同样压缩并长期缓存；service worker 安装时只预缓存首屏文件，分块在第一次使用时缓存。
- 测试：`test/lazy-views.spec.ts`（桌面：每个入口、占位、404、文件栏焦点、Mac 应用的添加远程主机）和 `test/mobile-lazy-views.spec.ts`（手机三档）。

### Mac 原生本机主机（仅主进程）

打包的 Apple Silicon 应用里，本机主机走原生（装在 `~/.local/lib/polyforge/current`）。入口都在 Electron 主进程（`darwin-host*.ts`），没有 preload、IPC、renderer 或步骤 agent 入口。

- **拉起**：应用启动时先结束上次留下、监听内置 AIHub 端口和主机页面端口（`host.json` 的 `aihubPort` 与 `port`，默认 8420 和 30143）且程序在安装目录下的子进程；`host-op.json` 显示进行中而进程已不在（且不是 stuck）时，原样重跑记录的命令加 `--resume`；然后由 `darwin-supervisor.ts` 先起 `current/bin/pf aihub`，就绪后起 `current/runtime/bin/node --env-file=<状态>/host/station.env current/station/station.mjs`。`hold` 存在时两者都停、不再拉起；崩溃退避 1–30 秒，5 分钟内崩 3 次发通知、菜单显示「反复崩溃」。
- **窗口与菜单栏**：关窗只隐藏，主机继续跑；菜单栏有「打开 Polyforge」（打开本机主机页面，用 `host-key` 登录）、「暂停接活 / 恢复接活」（`pf pause|resume --host`）、「安装本机主机 / 更新本机主机到 X」、「回到上一版本」、「卸载本机主机…」、「开机自启」（`app.setLoginItemSettings`；由登录项打开时不弹窗口）、「退出（停止本机主机）」——有步骤在跑时先确认；主机操作进行中不退出。`pf --json ops status` 显示有工单步骤或任务轮次在跑时开 `powerSaveBlocker('prevent-app-suspension')`，合盖睡眠挡不住。
- **首装、升级、回滚**：候选取频道签名信封里的 `bundle/darwin-arm64`（验签与 sha256）和 `~/.polyforge/dev-builds/host/` 里带 `.sha256` 的最新开发版，取较新者。客户端把包下载或复制到 `releases/.dl/`，用打包工具的验包核对 sha256 与布局，解到 `releases/<版本>.partial`、写入来源后改名发布；然后脱离应用启动该版本自带的 `runtime/bin/node hostop/hostop.mjs install|upgrade|rollback`。hostop 在 Mac 上停/起服务就是建/删 `hold` 并等端口上的监听者消失或稳定，`current` 用 rename(2) 切换，快照、迁移、验证（四项就绪后稳定 5 秒）、回滚与 Linux 共用同一流程和 `host-op.json` / `ops/<op>.jsonl` 格式；结果按最后一个事件发通知。另一组件已准备好的版本（`<状态>/host/prepared.json`，且 `releases/<版本>` 已在）也作为候选，没有就跳过。
- **卸载**：同一个 hostop 的 `uninstall`：暂停、建 `hold` 等子进程停下，删 `~/.local/bin/pf` 和安装目录；提交后应用关掉登录项，勾选「同时删除主机数据」时最后删 `<状态>`；工作空间目录永不删。
- **应用自更新**：开始替换前，主机操作进行中就不更新；否则先 `pf pause --host`，主机不空闲时可「强制继续」、继续等或取消（取消即 `pf resume --host`）。新应用起来时主机重新启动，暂停随之清除。

Linux 夹具：`test/darwin-host.test.ts`、`test/darwin-supervisor.test.ts`、`../hostop/test/darwin-host.test.mjs`；未在 Mac 真机验证。

### macOS Apple Silicon（macOS 13+）

在 `desktop/` 用 Node.js 22.12+ 构建本地测试 ZIP。在 Mac 上执行 `npm ci --include=dev` 和 `npm run package:mac`。打包器要求环境变量 `PF_TSNODE` 指向已构建的内嵌 Tailscale 节点（`cd apps/desktop/tsnode && GOWORK=off go build -tags ts_omit_logtail -trimpath -o <文件> .`），把它封进 `Resources/tsnode` 后才签名；直接要开发版产物的用 `tools/dev-build.sh client`（构建、打包、清理一条龙，见 `tools/release/README.md`）。打包脚本在 `.cache/` 中生成 ARM64 bundle，完成 ad-hoc 签名后再归档，输出 `release/polyforge-client_0.3.0_mac_arm64-adhoc.zip` 和对应的 blockmap，以及同一个 bundle 的 `release/polyforge-client_0.3.0_mac_arm64-adhoc.dmg` 和 `….dmg.sha256`（`sha256sum` 格式）。DMG 给浏览器下载用：卷名 Polyforge，里面是 `Polyforge.app` 和指向 `/Applications` 的链接，打开后把应用拖进「应用程序」；没有 `.DS_Store`（窗口大小、图标位置、背景图），Finder 按默认视图显示。zip 继续给 `install-mac.sh` 和应用内更新用。DMG 本身不签名，也不改变 Gatekeeper：ad-hoc 签名的应用从 DMG 拖装后，首次打开的拦截与 zip 版相同。打包最后把 zip 和 DMG 各自解开，与签名后的 bundle 逐项比对路径、权限、符号链接和内容，不一致就失败（`scripts/mac-dmg.mjs`）。macOS 上 DMG 由 `hdiutil` 生成（UDZO）。任一输出已存在时打包会退出。需要重建时，请使用单独的构建副本。

Linux x86_64 上先下载并校验上游 `rcodesign`，并准备 DMG 工具，再执行同一打包命令。DMG 工具是 hfsprogs 的 `mkfs.hfsplus`（apt）和从固定 commit 构建的 libdmg-hfsplus（Mozilla 维护的分支，Firefox 在 Linux 上做 DMG 用的同一套工具）的 `dmg`、`hfsplus`；`PF_DMG_TOOLS` 指向放这三个可执行文件的目录。脚本用 `hfsplus addall --symlinks=clone_link` 把 bundle 写进 HFS+ 映像（符号链接保持为链接，权限照抄），再用 `dmg -c zlib build` 压成 UDZO：

```sh
sudo apt-get install -y hfsprogs cmake libbz2-dev zlib1g-dev
mkdir -p .cache/dmg-tools/src
commit=e18579b391950589b9ed16ee630c54ce4319bb29
(
  cd .cache/dmg-tools &&
  curl -fsSL "https://codeload.github.com/mozilla/libdmg-hfsplus/tar.gz/$commit" -o libdmg-hfsplus.tar.gz &&
  printf '%s  %s\n' f86ff29e206b1ebe68cd30bb88c2e32aeabd28eb2c0cd18aa09045c5ae3d879c libdmg-hfsplus.tar.gz | sha256sum -c - &&
  tar -xzf libdmg-hfsplus.tar.gz -C src --strip-components=1
) &&
cmake -S .cache/dmg-tools/src -B .cache/dmg-tools/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_DISABLE_FIND_PACKAGE_OpenSSL=ON \
  -DCMAKE_DISABLE_FIND_PACKAGE_LibLZMA=ON -DCMAKE_DISABLE_FIND_PACKAGE_LZFSE=ON &&
cmake --build .cache/dmg-tools/build --target dmg-bin hfsplus &&
mkdir -p .cache/dmg-tools/bin &&
install -m 0755 .cache/dmg-tools/build/dmg/dmg .cache/dmg-tools/build/hfs/hfsplus .cache/dmg-tools/bin/ &&
ln -sf /usr/sbin/mkfs.hfsplus .cache/dmg-tools/bin/mkfs.hfsplus
export PF_DMG_TOOLS="$PWD/.cache/dmg-tools/bin"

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

#### Developer ID 签名与公证

正式签名在 macOS 上构建。用 `security find-identity -v -p codesigning` 找到 `Developer ID Application` 身份，在发布 CI 中固定同一个 40 位证书 SHA-1 指纹。`PF_CLIENT_SIGN_IDENTITY` 选择该身份并输出 `-signed.zip` 和对应的 blockmap。

```sh
npm ci --include=dev
export PF_CLIENT_SIGN_IDENTITY='<40 位 Developer ID Application 证书指纹>'
# 如需公证，设置预先存入钥匙串的 notarytool profile（必须同时有签名身份）。
# export APPLE_KEYCHAIN_PROFILE='polyforge-client-notary'
npm run package:mac -- --preflight
npm run package:mac
```

预检验证配置、可用签名身份和输出路径。设置 `APPLE_KEYCHAIN_PROFILE` 后脚本等待 Apple 公证通过并装订 app，可选用 `APPLE_KEYCHAIN` 指定 profile 所在的钥匙串。脚本会从最终 ZIP 解包并验证签名及证书，启用公证时也验证装订票据。

#### 应用的新版本提示（「检查更新…」）

应用不自己替换自己（ad-hoc 签名的应用用不了 Squirrel，原来的 `client-updater.ts`、`client-update.json`、`scripts/client-releases.mjs` 已删除）。菜单 Polyforge →「检查更新…」（`src/main/app-update.ts`）：

- 本包的版本是 `Resources/release.json` 的 `version`（`src/main/channel.ts` `appRelease`，`scripts/package-mac.mjs` 由 `PF_APP_RELEASE` 写入）；没有它的包（Linux、Intel Mac、未给版本的包）没有这个菜单项。
- 更新频道：设置 › 界面 › 使用偏好 →「Mac 应用」节的「更新频道」（`src/renderer/settings/SettingsUpdateChannel.tsx`，只在 Mac 应用里出现，写在本设备）：正式版 `release` / 预览版 `rc`；没选过时读预览版（`src/main/channel.ts` `effectiveChannel`）。选择存在 `userData/update-channel.json`（`{"schema":1,"channel":"<名>"}`，0600；没有或读不懂就是没选过），经 `window.polyforgeClient.updateChannel`（`get` 回答 `{channel, choices}`、`set`；IPC 通道 `CLIENT_UPDATE_CHANNEL`，Mac 应用的 IPC，step agent 访问不到）读写。应用自己的更新读所选频道**和比它稳定的频道**（预览版 → 预览版、正式版；正式版只读自己），取发布顺序最新的那个，安装命令用它所在频道的 `install-mac-<频道>.sh`；某个频道没有 Mac 版就跳过，读不了就整次检查失败。共享 AIHub 的升级仍从所选频道读。换频道后下一次读取就生效，后台提示立即重查一次。**只往前走**：最新版比当前的新才提供更新，从不降级。主机自己跟哪个频道是主机的设置，与这里无关。
- 读所选频道的上线指针 `https://dl.polyforge.silgrid.ai/channels/<频道>/mac/manifest.json`（主进程 `net.fetch`，走系统代理，15 s，最多读 64 KiB），先用内置公钥验签（`channel.ts` 的 `channelOf`：两个频道同一把钥匙，key id `dev-1a312310322d2bf5`，即 `https://dl.polyforge.silgrid.ai/keys/dev.pem`；规则同 `packages/contract/src/envelope.ts`），再要求 `kind=mac-app`、`channel=<频道>`、`arch=arm64`。验签不过、取不到、或不是本机架构：「无法检查 Polyforge 更新。请检查网络后重试。」
- 版本按发布顺序比较（`@polyforge/contract` 的 `newerRelease`，即 `release-order.mjs`：`X.dev.N` 排在 `X` 之前，过渡版 `0.3.0-rc.3.1` 在 rc.3 与 rc.4 之间）。不比本包新：「已是最新版本（X）」。更新：原生对话框「Polyforge X 可以安装了」，写明当前版本和主页上所读频道的安装命令 `curl -fsSL https://polyforge.silgrid.ai/install-mac-<频道>.sh | sh`（`install-mac-rc.sh`、`install-mac-release.sh`；不用主页的 `install-mac.sh`，它跟随主页当前的主频道）（应用不在 `/Applications` 时加 `PF_APP_DIR='<所在目录>'`）。按钮：「在终端中安装」（写一个 0700 的 `.command` 文件交给「终端」打开，运行同一条命令，结束后等回车再关窗口；`install-mac.sh` 自己再验一次签名、下载、核对、退出 Polyforge 并替换）、「复制安装命令」、「打开主页」、「稍后」。检查进行中菜单项显示「正在检查更新…」并禁用。
- 后台提示（polyforge#313，rc.1）：主进程另有一个后台检查（`app-update.ts` 的 `peek` 与 `watchAppUpdate`），启动约 1 分钟后读同一个签名清单，之后每 6 小时一次（读不到时 30 分钟后再试）。它不弹对话框、不报错，整个应用只查这一次，不按窗口数重复。结果经 `window.polyforgeClient.appUpdate`（`state`、`onChange`、`check`；IPC 通道 `CLIENT_APP_UPDATE`，任何主机页面都能读，远程主机的页面也一样，因为这是这台 Mac 自己的应用）交给页面：左上角品牌的版本行标琥珀色「↑」，版本弹层底部多一行「Polyforge 应用 X 可以安装了」和「安装…」。「安装…」就是本菜单项的检查和对话框；菜单检查的结果也会更新这个提示。这里只负责发现和提示：安装仍走上面的 install-mac.sh，应用不自己替换自己（Squirrel 自更新在有 Developer ID 之前保持隐藏，dev.25）。`appUpdate` 是 Mac 应用的 IPC，不是主机或 AIHub 的路由，step agent 访问不到。rc.1 之前的应用没有这个成员，页面就不显示这一项。

#### 验收已交付的测试包

在 Apple Silicon Mac 上下载本轮交付的 `polyforge-client_0.3.0_mac_arm64-adhoc.zip`。在 `desktop/` 运行以下命令，按下载位置调整 `zip`，保留日志与退出码：

```sh
zip="$HOME/Downloads/polyforge-client_0.3.0_mac_arm64-adhoc.zip"
sha=b732fc030ac5bc0c524e1ef2f2d51e02827d52820f63a9ab6d389f53c26cb7ce
accept_exit=0
/bin/bash scripts/accept-mac.sh "$zip" "$sha" >mac-acceptance.log 2>&1 || accept_exit=$?
printf 'accept_exit=%s\n' "$accept_exit" >>mac-acceptance.log
```

脚本核对 SHA-256，在临时目录解包并记录严格签名检查和 Gatekeeper 评估。`codesign_exit=0` 表示签名完整。Gatekeeper 启用时，`spctl_exit=0` 表示本次评估通过。若输出 `rejected`，回传拒绝原因。其他评估错误也请回传原文。ad-hoc 测试包未经公证，Gatekeeper 可能拒绝。

SHA 和签名通过后，用 Finder 解压同一份已校验的下载件，再双击 `Polyforge.app`。若系统拦截，请回传提示原文。若窗口正常出现，请连接已授权且证书受信任的 HTTPS 工作站，打开已有测试会话，发送一条测试消息并确认收到一轮新输出。回传 `mac-acceptance.log`、启动结果和 HTTPS／会话结果，不附凭据。

## 工作空间

- 打开已登录的主机页面，在侧栏「工作空间」的「+」或「设置 → 工作空间 → 添加工作空间」填入主机上已存在的绝对目录；「未登记的映射」也可带入目录。桌面应用对已保存 SSH 目标的远程主机另有「浏览主机文件夹…」：主进程用保存的目标和应用钥匙经 SFTP 只读列出 SSH 账户看得到的子目录（`RemoteInstall.listDirectories`，不跟随符号链接，每层最多 1000 个），`/` 下除 `/` 本身外都可选，选中后填入路径框；受保护目录仍由主机登记时拒绝。浏览器只能输入路径，客户端电脑的文件夹选择器不能用来选主机目录。主机校验目录和权限，并使用真实路径登记，不创建工作空间根目录，登记后初始化目录布局。需要配置项目时，另用「项目绑定」。
- 「维护 → 注销工作空间」移除工作空间配置节（含项目映射和记忆策略），保留目录、文件、capsule，会话留在「已注销的工作空间」作为只读历史。运行中的会话、终端或工单等可能阻止注销，页面显示主机给出的原因。重新登记后按需绑定项目。
- 登记和注销只走同源网页的所有者登录与专用端点（`/api/workspaces/register`、`/api/workspaces/deregister`）。

## 事件刷新

`Workstation.subscribeTopic` 把每个不同 topic 作为一个频道加到页面已有的流上，同一 topic 的组件共享频道。最后一次退订关闭该频道，不影响会话和终端。断线走连接栏的重试，按频道上次收到的 epoch 和序号续传。页面根注入 `TopicContext`，组件用 `useTopic` 触发读取；没有事件的资源曲线等仍用 `usePoll`。

## 会话能力

- 主机界面只连接提供它的主机（HTTPS 或普通 HTTP，任意主机名），用同源的登录 Cookie 认证，刷新后自动恢复登录。Mac 应用由主进程用保存的密钥登录每台主机，页面不问密码；普通浏览器在中央「设置主机」输入主机密码。
- 对话框的 ×、Esc 和「取消」随时都能点，操作进行中也一样（owner 2026-12-03）。只读的操作随对话框一起中止：「主机设置」和登录过期提示里的登录（请求中止，页面不留连接；若关闭前主机已接受密码，浏览器仍留着登录 Cookie，刷新页面会自动登录）、发布审阅和删除工作流确认框读取的预览。写操作不中止，也不显示「已取消」：建工单、建群、删群、新建自定义工作流、发布、放弃草稿、删除工作流、登记、重命名、注销或停用工作空间、保存或删除子代理类型、删除连接等关闭后在后台做完，结束时用右下角提示说明结果（成功，或主机给的原因；建工单、建群结果未知时提示核对列表），不打断期间打开的对话框和所选内容（后台添加的工作空间列进侧栏，但不展开它的分组）；原本就显示在页面上的结果（列表刷新、页内提示）照常显示。二次确认框（`ConfirmDialog`）同样随时可关。「添加远程主机」的规则见「经 SSH 安装」；「导入 v0.2」对话框暂不按此规则（上传只能用它自己的「取消上传」）。
- 侧栏顶部是两张同级的折叠卡（polyforge#419）：「polyforge」（工单、记忆、工作流、AIHub 四个入口）在上，「工作空间」在下，后面是「对话」。卡标题带折叠箭头；卡里的子项（四个入口、各个工作空间，以及「未初始化目录」「已注销的工作空间」下的行）左边不画箭头，统一比卡标题多一级缩进（子项图标对齐卡标题文字，25 px），工作空间是否展开由下面有没有会话列表体现。「polyforge」卡默认展开，折叠状态存在主机的界面状态 `polyforgeFolded` 里，刷新后保持（「工作空间」「对话」的折叠仍只随当前连接保留）。手机抽屉同样结构。
- 侧栏按工作空间分组。「工作空间」按登记顺序列出登记的目录，显示名称和 AIHub·项目（未配置时为「未配置项目」）；组内「+」在该目录新建会话；菜单的「重命名」「配置项目」「重新初始化」「停用」都打开 设置 › 工作空间 里这个工作空间的对应行（名称框、项目绑定、「维护」节、「启用」开关，dev.30 Q6），菜单本身不写任何东西；停用后保留项目映射和目录，不再用于新会话或认领，停用后它和它的会话从侧栏和各个选择器里隐藏，出现在设置列表的「已停用」里，用同一个开关重新启用。「对话」是在主机根目录运行的会话（rc.3 前叫「普通对话」）。「polyforge」「工作空间」与「对话」是同一级标题（12px、700、muted 色），各带折叠箭头：「工作空间」一次收起或展开全部工作空间组，与「对话」的折叠互不影响；两者的折叠状态随当前连接保留（换主机时恢复展开），筛选时照常列出匹配的会话，打开或新建其中的会话会重新展开。工作空间注销后，它的会话列在「已注销的工作空间」下（按工作空间名分组；这一节和其下「N 个会话早于 M 天未列出」等筛选提示在会话列表最后，列表不满一屏时贴在侧栏底部；标题与「工作空间」同级同样式、带折叠箭头，折叠状态存在主机的界面状态 `deletedWorkspacesFolded` 里，刷新后保持，筛选时照常列出匹配的会话，polyforge#330）：只读，可查看、复制消息，或「另起新会话继续」（在「对话」新建会话，草稿带上原会话的要点），也可逐个删除（行尾的删除按钮，确认框和删除与会话「⋯」里的「删除」相同）。其余会话按目录列在「未初始化目录」；每个目录都可「添加为工作空间」（对话框的路径框填入该目录）。「工作空间」标题旁的「+」打开「添加工作空间」（见上节「工作空间」）。新建会话只能在工作空间或「对话」：侧栏组内「+」、「对话」的「+」（读屏名称「新建对话」）和窗格的「新建会话」直接打开新标签（窗格按当前会话的工作空间，否则「对话」），默认 Pi。首条消息发出前可在输入框的 Harness 菜单改用另一 Harness：界面在同一目录新建该 Harness 的会话，原位替换标签并带走草稿，再删除被换下的空会话（`DELETE /api/sessions/<id>`，主机只删没有消息、未运行的会话；这是它唯一的用途）；删除失败不影响新会话，只以提示告知，被换下的会话仍列在侧栏。路由见 [主机服务说明](../station/service.md) 的 Workspaces 段。
- 主机服务本身的失败都带 JSON 原因；没有原因的 502/503/504 来自主机前面的代理（如 tailscale serve），和连接被拒或中断一样，界面写「主机服务暂时连不上（HTTP n，网络波动或主机正在重启），请稍后重试。」或「主机无响应…」，不当作主机的结论。侧栏读工作空间遇到这类失败时保留上次的列表，按 1、2、4 秒自动重读三次，仍失败才显示原因和「重试」（「设置 → 工作空间」用同一份读取）。会话列表每 5 秒的读取一旦成功，就清掉之前刷新失败留下的提示。
- 侧栏的会话行仿 pi-web 的会话列表：标题下一行是最新消息的时间（相对时间：一分钟内「刚刚」，其后按分钟、小时、天，如「5分钟前」「45天前」；悬停显示精确时间）和 Harness。标题前的状态位：运行中是转圈，空闲但有后台任务或子 Agent 在跑是灰色慢转圈（读屏「后台运行中」），等待答复是琥珀色问号，有未看过的新消息是绿点（主机记录每个会话看到哪条消息为止，`seenAt`；会话在窗格里显示即算看过（手机一次只显示选中的窗格，其余窗格里的会话不算），换窗口、刷新都一致，浏览器不存任何状态）；其余是会话图标。会话标签页（桌面的标签栏；手机没有标签栏，状态位在顶栏的会话名前，读屏描述相同，见「手机范围」）在标题前显示同一个状态位（owner 2026-12-05）：与侧栏同一份判定（`../../packages/ui/src/session/session-activity.ts`，按会话 id 读同一次会话列表）、同一个组件（`SessionRows.tsx` 的 `ActivityMark`），当前显示的标签不出绿点；没有状态的标签不留空位，直接是标题；标签的读屏描述和悬停提示带上「运行中」「后台运行中」「等待答复」「有新消息」。后台工作的标记实时：本页事件流开着时（看着任一会话或开着终端），主机把所有会话的后台工作变化广播到这条流（开流时先给一次全量），侧栏和标签的状态位、窗格的「后台 N」都按它即时更新，不受「一条事件流最多订阅 4 个会话」限制（`../../packages/ui/src/kit/background-store.ts`）；事件流没开、或主机是不发这种帧的旧版本时，侧栏和标签按 5 秒一次的会话列表（`backgroundSessionIds`）显示，窗格按自己的订阅。侧栏每 5 秒（页面可见时）读一次会话列表，别的窗口开始或结束的运行也会显示；本页面打开着的会话开始或结束运行、开始或结束等待答复时立即再读一次（`SessionView` 的 `onActivity`），所以很快结束的回复也能看到转圈。悬停行尾出现「⋯」：「重命名」在原位把标题变成输入框（名称全选，Enter 保存，Esc 或焦点离开取消，留空保存则恢复用首条消息命名）；「归档」把会话移出各分组，列表底部出现「已归档 N」，点开在原位列出已归档的会话（按工作空间、对话分组），可打开只读查看或「恢复」放回原分组，「返回」回到会话列表；「删除」弹出确认框，写明会话名和要删除的内容：主机上的全部消息记录和 Harness 自己的会话文件（Pi 的会话 JSONL；Claude Code 是 `~/.claude/projects` 下的会话 JSONL，删除后不能再 `claude --resume`），工作目录里的文件不受影响，删除后无法恢复；会话正在运行时确认框写明会先停止它，确认后主机先停下运行（最多等 10 秒，停不下来就不删并说明原因）再删除。Pi 会话的子代理保留了隔离工作树（worktree）时，确认框按「分支 · 路径」列出它们（`GET /api/sessions/<id>/worktrees`），并给「同时移除这 N 个子代理工作树」勾选项，默认不勾：不勾时工作树留在主机上（之后只能在终端里 `git worktree remove`）；勾选后主机先停下会话、逐个移除工作树（未提交的改动一并删除，分支上有提交时保留分支），再删会话，任一移除被拒则会话不删、提示原因。dev.26 之前的主机不列工作树，确认框照旧。会话运行或等待答复时「归档」不可用，菜单里写明原因（主机同样拒绝）；重命名不受影响。各组（含已归档列表）按最新消息排在前，没有消息的按创建时间。已注销工作空间的只读会话没有「⋯」，用行尾的删除按钮，删除同上。
- 侧栏各行（「工作空间」等节标题、工作空间组头、会话行、已注销工作空间的会话行）的悬停与键盘聚焦按整行高亮（polyforge#368，`app-shell.css`）：鼠标在行内任何位置、焦点在行内或行的「⋯」菜单打开时，整行连同右侧的数字、「⋯」和「+」一起换成主题变量 `--nav-hover` 的底色（比按钮的 `--hover` 深一档、比当前会话的 `--nav-active` 浅，浅色、雾青、深色各一值）；行的主按钮自身不再另加悬停底色，鼠标移到「⋯」「+」等小按钮上时它们在整行底色上再叠一层半透明的 `--nav-hover-layer`。当前会话行保持 `--nav-active`。
- 分屏后空窗格写「在此窗格打开会话」，「选择会话」打开「在当前窗格打开会话」（`PanePicker.tsx`、`pane-picker.ts`，polyforge#365）：顶部是搜索框（按标题、工作空间、Harness、目录筛选，空格分开的词都要命中），下面每行固定两段——标题最多 2 行、超出省略，下一行小字是「工作空间 · Harness」，会话已在别的窗格打开时再加「· 已在窗格 N 打开」；行高随内容，长标题不会压到相邻行，窄窗口同样。主机对有名字的会话给名字，没有名字的给首条消息，标题统一取第一行的第一句，去掉 Markdown 标记，链接只留文字、网址只留主机名、路径只留最后一段（两段的「A/B」照旧），悬停显示原文。列表按最近使用（最新消息）排序，本页刚建、主机尚未列出的排最前；已注销工作空间的只读会话放在最后的「已注销的工作空间」小节。底部「新建会话」照旧在这个窗格直接新开（按窗格当前会话的工作空间，否则「对话」）。空窗格里「选择会话」右边还有「新建会话」（polyforge#367，`PanePicker.tsx` 的 `NewSessionMenu`）：主机上有多个工作空间时，鼠标悬停、点击或键盘（Enter、Space、↓）展开工作空间列表（停用的不列），每行是名称和绑定的项目（AIHub·项目，没有时「未配置项目」），点哪个就在那个工作空间、这个窗格里新建会话，Harness 与侧栏组内「+」相同（默认 Pi）；菜单里 ↑↓ Home End 移动，Esc 收起并回到按钮，鼠标移开收起（点击展开的要再点一次或点别处）。只有一个工作空间时直接新建、不弹列表；一个都没有时，菜单写明还没有工作空间，「去设置添加工作空间」打开 设置 › 工作空间。不分屏时空窗格仍是一个「新建会话」，直接新开（同上）。
- 侧栏的疏密（owner 2026-12-05；行高与字重 2026-12-06 改，polyforge#313，参照 pi-web，推翻 12-05「手机抽屉再压紧」）：左上角品牌的图标 30 px（原 25 px 放大 20%），在名称与版本两行文字的整体高度里上下居中；Mac 应用全屏时（没有红绿灯）和窗口模式下，品牌都在整块 74 px 里上下居中；窗口模式下水平方向让开红绿灯（从 78 px 起），不和红绿灯重叠（polyforge#419）。桌面上会话行 44 px、行间 2px，工作空间行 36 px（「紧凑列表」照旧收紧）；手机抽屉开了「紧凑列表」时工作空间行和会话行缩到 36 px（低于 44 px 触控下限，owner 12-07 接受）、字行更紧，行里的「＋」「⋯」宽度不变，设置里这一项在手机上的说明也这样写（polyforge#380）；手机抽屉（700px 以内的触屏）按触控规范：会话行 48 px、行间不留空，工作空间行和底部的设置与端口 44 px，顶部工单、记忆、工作流、AIHub 这组页面入口 36 px、之间不留空（polyforge#335，owner 12-07 接受这组低于 44 px 的触控下限），品牌区 52px（不再与顶栏加标签栏同高，抽屉盖住了它们）。层次靠字重和颜色拉开：工作空间名加粗（普通屏上为 600）、一直是正文色，桌面 13 px、手机 14 px；会话标题常规字重、正文色（当前会话 600，普通屏上为常规），桌面 12 px、手机 13 px；下面的时间行 11 px 常规、灰色。整行都可点，行里的图标按钮宽 44px。
- 侧栏的品牌图标、底部一行与折叠（polyforge#375）：桌面上品牌图标 34.5 px（上面的 30 px 再放大 15%），名称和版本的字号不变，仍在两行文字里上下居中；手机抽屉仍是 30 px。桌面底部一行只有图标，整体靠右（polyforge#417）：从左到右「设置」、「端口」（监听中的端口数是图标右上角的小徽标，读屏名称是「端口」、描述「N 个在监听」）和最右边的「收起侧栏」，悬停提示和读屏名称就是这几个字，任何侧栏宽度下都不换行；手机抽屉底部同样只有「设置」「端口」两个图标（端口带同样的徽标），靠右，各 44 × 44 px，没有折叠按钮。点「收起侧栏」后侧栏收成 52 px 的窄栏：只剩品牌图标、三张卡的图标（polyforge＝四宫格、工作空间、对话；polyforge#419）和底部三个按钮（最下面的变成「展开侧栏」），四个入口、工作空间、会话列表和拖动宽度的手柄都不显示。鼠标移到卡图标上（或键盘聚焦、点按）在窄栏右边弹出浮框，移出后 0.3 秒才关，鼠标移进浮框不关，Esc 关闭并把焦点放回图标：polyforge 浮框是四个入口，点了进对应页面；工作空间浮框是工作空间列表（同展开侧栏的行，带筛选和添加），点某个工作空间在浮框里展开它的会话，点会话进入；对话浮框是对话列表和「新建对话」。品牌图标有悬停提示「Polyforge <Bundle 版本>」，设置、端口、展开侧栏的悬停提示就是名字。焦点留在同一个按钮上，Tab 顺序是品牌、三张卡、设置、端口、展开侧栏。折叠是这台设备自己的选择，存在页面的 localStorage（`polyforge.rail-collapsed`），不写进主机的界面状态，刷新后保持，别的设备不受影响；窗口窄到 760 px 以内（侧栏变成抽屉）时不折叠，按钮也不显示。Mac 应用的窗口模式下，窄栏的品牌图标放在红绿灯那一行（上 48 px）下面，顶栏的第一个控件从红绿灯右边开始。
- 会话列表滚到顶部后继续下拉（触控板、鼠标滚轮或触屏）即刷新：顶部先露出细蓝线与「继续下拉刷新」，刷新时显示「正在刷新…」；会话结束后列表也会自动刷新，主机菜单里没有刷新项。主机一次返回全部会话（接口不分页），所以没有上拉加载。顶栏不再有「刷新会话」和「主机设置」。顶栏主机菜单只列主机，没有认证或编辑连接的项：Mac 应用列出本机和全部远程主机并有「添加远程主机」，浏览器和旧版 Mac 应用只列当前主机（Mac 本机叫「本机」，其余显示主机名和端口）。退出登录在 设置 › 主机 › 此主机 页末的「登录」节，只有浏览器显示「退出此浏览器」（先确认），Mac 应用自动登录每台主机。浏览器未登录或登录过期时从中央「设置主机」或数据页的「登录主机」输入密码；Mac 应用在登录过期时自动请主进程重新登录，失败时中央和数据页的按钮是「重新登录」。没有工作空间时，侧栏只显示「暂无工作空间」。顶栏没有面包屑（UI-COPY，polyforge#317）：工单、记忆、工作流、AIHub、会话都是顶层页，由页面自己的标题和左栏的当前项说明在哪。
- Bundle 版本：左上角品牌下方的版本号是 **Bundle 版本**（主机 `/api/version` 声明的发布版本，与设置 › 主机 › 此主机的「Bundle 版本」同一次读取；可访问名「Bundle 版本 X」），点它打开版本弹层（标题「Polyforge」）：Mac 应用自身有新版本时一行「Polyforge 应用 X 可以安装了」和「安装…」（即菜单「检查更新…」），下方是「查看发布」。弹层出现在按钮下方；点弹层外、再点按钮、按 Tab 移出、窗口失焦或按 Esc（焦点回到按钮）都会关闭它。在 Mac 应用的窗口里，弹层打开期间顶栏和品牌行暂时不能拖动窗口。主机自己的更新在左下角的主机更新卡片（`NativeHostUpdateCard.tsx`）。
- 新版本提示（`src/renderer/update-watch.ts`、`BrandVersion.tsx`）：Mac 应用自身有新版本时，品牌的版本行后加琥珀色「↑」，按钮的描述写「Polyforge 应用 X 可以安装了」。
- 工单、任务、记忆页的筛选条只在列表栏上方，详情栏顶部与筛选条顶部对齐，都是一行、下拉在前、搜索框占余下宽度：工单页依次是「项目」下拉、「类型」下拉、「状态」下拉、搜索框；任务页是「项目」下拉、搜索框；记忆页是「项目」下拉、「类型」下拉、搜索框。「项目」下拉（`ScopePicker.tsx`，弹层单选）按工作空间分组：组头是工作空间名，组内是该空间的 `<AIHub>.<项目>`，工单、任务页每组首项「全部项目」（该工作空间全部）；选另一工作空间的项即同时切换工作空间与项目。收起时按钮显示项目名（同一空间内别的 AIHub 有同名项目时写完整 `AIHub.项目`，别的工作空间有同名项目时加「 · 工作空间」），未筛选时只有一个工作空间写「项目」、多个写「<空间> · 全部项目」；按钮最窄约 6 个字、最宽 220px，以省略号结尾，悬停提示与可访问名是「<空间> · <AIHub.项目>」。类型、状态下拉未筛选时写「类型」「状态」，筛选后显示所选值。列表栏窄到放不下时（按工具栏自身宽度：工单 ≤430px、记忆 ≤370px、任务 ≤310px），搜索框收成放大镜：点击、Tab 聚焦、按「/」或直接输入时展开，空着时 Esc 或失焦收起，有字时保持展开（Esc 先清字）。三页的列表栏同宽（`list-filters.css` 的 `--list-columns`，.68fr／1.42fr）。工单行标题最多两行，其余以省略号收尾，悬停可见完整标题。记忆页选了单个项目时，行内只写类型和日期，不再重复项目名（UI-COPY）。尚未添加工作空间时，两页显示同一个空状态（图标、「暂无工作空间」），按钮「添加工作空间」直接打开添加对话框。
- 工单页（含任务）离开手机时列表与详情并排，页面窄到 500px 也如此（例如 1280 宽的窗口打开右栏时约 510px），列表栏至少 220px 或整行的 42%：点开一行，详情显示在右边的详情栏，列表留在左边、该行高亮；换一行只换右边，列表的筛选、已读到的页和滚动位置不变；详情标题行末尾的「关闭详情」（×）关掉详情，焦点回到那一行。团队消息、右栏「完整工单」等链接打开工单时同样选中列表里的那一行并滚到可见处（该行不在已读到的页里或被状态筛选排除时只显示详情）。页面不到 500px 时详情代替列表，用「返回列表」回去；手机照旧（详情代替页头与列表，标题行「←」返回）。记忆页和工作流页的断点不变（900px 窗口或 650px 页面）。
- 工单正文、评论和步骤对话里 Agent 的回复按 Markdown 显示，与会话回复同一个组件（`SafeSessionMarkdown.tsx`：标题、列表、表格、代码块、链接、```svg／```mermaid 图；原始 HTML 只作文字，图片只认数据图片，SVG 去掉脚本、事件属性和图外引用，不加载外部资源）。长正文先显示开头约一屏（`min(55dvh, 520px)`，700px 以内的窄屏 28dvh，好让手机首屏仍见步骤），末尾渐隐，「展开全文」看其余、「收起正文」收回。工单页里正文和步骤回复中的票号（`#123` 指本工单所在项目，`项目#123` 指那个项目；链接文字和代码里的不算，`work-ref.ts`）是链接样式的按钮，点了在工单页打开那张票（与团队消息的工单链接同一流程：不在已读的页里就按编号单独读取，找不到时提示）；会话回复里写明项目的票号（`项目#N`，光写 `#N` 不算）同样可点，点了跳到工单页打开那张票；记忆、文件等别的页面里票号仍是文字。工单有评论时（主机详情的 `comments`，AIHub 的评论原样透传，最多最近 200 条），「执行步骤」下面是「评论 N」：按时间排，每条写作者和时间；回复先引一行所回的那条（「回复 <作者>（<时间>）：<开头一行>」，所回的不在这批里时写「回复一条较早的评论」），再是它自己的 Markdown 正文。工单的步骤记过运行记录时（主机详情的 `notes`，进程内 `pf file note list <wi>`，按记录时间排），评论上面是「运行记录 N」：每条写类型（自行决定／待确认／注意点／范围外／风险）、标题和状态（未整理／已处理／尾巴／不处理），一行步骤、轮次和时间，再是理由和证据，最后一行收尾理由；只读，没有人再对运行记录下结论。没有运行记录时不显示这一节；读不到时（主机详情的 `notesError`，例如 AIHub 版本还没有运行记录）这一节只写原因，详情其余部分照常。
- 工单、任务、记忆页在两栏宽度下左右各自滚动：页头、筛选条和搜索框不动，左边列表和右边详情各在自己的栏里滚动，换选中项时详情回到顶部；单栏（窄屏或窄窗口）仍整页滚动。工单和记忆列表按页读取（`PagedList.tsx`）：列表滚到底自动读下一页，列表末尾正中是虚线向下箭头（也可点击读取），读取中显示转圈，读完显示「已全部加载」；某页读取失败时箭头处显示原因，点击重试，不会自动重读。搜索只查已读到的行，匹配很少、列表末尾仍在视野内时会继续往下读，直到找到或读完。记忆页的「记忆类型」（全部类型、设计、评审、决策、审计、模块地图、工单总结、经验、事实、方法论、规则）同样只筛已读到的行、末尾在视野内时继续读：一条记忆列在它显示的类型标签下，「经验」是 `experience.*` 但不含显示为「工单总结」的 `experience.wrap`，`doc.*` 中没有专名的（标「文档」）和未知类型只在「全部类型」里。主机的记忆列表（`pf recall`）不按类型读。记忆正文按 Markdown 显示（与会话回复同一个组件，原始 HTML 只作文字）。
- 设置的版式（dev.31 SETLAYOUT，owner 12-05：恢复 dev.29 的布局，`SettingsView.tsx`、`settings/nav.tsx` 的 `desktopRows`、`settings-view.css`）：桌面上左栏一级 5 项，每项一行，不分组、不折行：界面、主机、Harness、AIHub、工作空间（「子代理」并入 Harness 的页签，polyforge#314；polyforge#316 起没有「能力档」页，记着它的界面状态打开 Harness 的「默认值」页签、主机默认回退链一节）。「界面」「主机」在页内左边列出各自的页（240px 二级列表，dev.29 的「常规」列表），右边是选中的页，页标题 16px；再点同一项回到它上次看的页。左栏、二级列表、详情各自滚动（工单、记忆页同理）。窗口比 dev.30 大 10%（宽最多 1161.6px、窗口宽减 80 的 88%，高最多 851.84px、窗口高减 80 的 96.8%），字号不变；设置和所有对话框（`.desktop-dialog-head`）的标题栏矮 10%（设置 42→38px，对话框 41→37px），手机不变。行沿用 dev.29 的排法：标签和说明在左、控件在行的右端、两行之间一条细线，文本框占 min(360px, 60%)；只读信息用 12px 灰色标签，短值紧凑排在右侧。标签不逐字断开，像「HTTPS 证书」这样带长说明和操作的行把内容排到标签下方；节标题与正文同大（13px，界面的中等字重）；作用范围在页标题旁写一次，节只在和页不同时才标（UI-COPY）。页签里只有一节时，节标题只留给读屏（页签就是它的名字）。可编辑的文本框一直显浅边框。内容多的页分页签（`ui.tsx` 的 `PageTabs`，`openSettings(page, { section })` 打开含该节的页签）：Harness 每个 Harness 分「安装与登录 · 模型 · 默认值 · 子代理 · 环境变量 · AGENTS.md」（「默认值」页签含主机默认回退链）；AIHub 每个 AIHub 分「详情 · 项目 · 用户」（见下）；工作空间每个工作空间分「基本信息 · 项目绑定 · 维护」；Mac 应用里的「此主机」分「连接（连接、网络、移除）· 资源与安装（版本、资源、安装参数）· 数据（导出、本机密钥）」，主机菜单「管理…」打开的其他主机分「连接 · 资源与安装」，空页签不显示，浏览器和手机不分页签。手机仍是 dev.30 的两级全屏设置（加 dev.31 的详情层），按界面 / 主机 / AIHub 分组，只列手机范围内的页（见「手机范围」；`nav.tsx` 的 `desktopOnly`）。导航表的分组是唯一的共用改动点：在某组加一行页面，桌面就落在该组的二级列表或页签里。
- 设置 → 界面（`settings/SettingsInterface.tsx`，值都存在主机的界面状态里，页标题旁标「此主机」）：外观分「主题」「字号」（界面字号、对话字号）「布局」（会话宽度、窗格最小宽度 600–1980px，dev.31 起，以前存的 280–590 读作默认 640、紧凑列表）；使用偏好分「对话」（发送快捷键）「侧栏」和「入门」；终端只有「终端面板」一节，最后一行「主题」是终端配色的预览（见下文「终端」）。不超过 4 个短选项的用分段按钮，字号和宽度都是滑块（带 ↺，停 300ms 才写），长列表（终端字体）用下拉。「入门」把开第一个会话的三步各画成一行（已完成的标「已完成」）：「添加或切换主机」「管理连接」在设置里跳到 主机 → 此主机 和 Harness，「新建会话」关闭设置并新开会话（连接主机前不可用并写明原因）；没有单独的引导对话框。
- 设置 → 界面 → 使用偏好 → 侧栏：「隐藏规则」每行一个关键词（Shift+Enter 换行，Enter 保存），会话名称或首条消息包含它（不区分大小写）即不列出；「显示已过滤的会话」仍列出它们；「只显示最近 N 天」按会话最近活动时间（主机报告的 `modified`；未报告的会话不隐藏；默认 15，0 为全部，范围 0–365，超出范围不保存并在原地提示）。打开、运行中或等待答复的会话始终列出，侧栏底部显示被隐藏的数量。
- 设置 › 主机 › Git 与 GitHub（polyforge#314 起 Git 身份与 GitHub 合成一页：先「提交身份」一节，再「GitHub 账号」「gh 命令行」；`openSettings('github', { section: 'identity' })` 到提交身份；手机上只显示默认身份和 GitHub 账号，按远程地址、手工配置和 gh 命令行请在电脑上看、改）。提交身份（`src/renderer/settings/SettingsGitIdentity.tsx`、读取在 `settings/git-identity-client.ts`，主机侧 `packages/host/src/git-identity.ts`）：这台主机上的提交署谁的名字（工单里的提交、封存推送、终端里的 git）。「默认身份」改名字和邮箱（`~/.gitconfig` 的 `user.name`/`user.email`），Enter 保存；「按远程地址」每条规则一张卡片：远程地址写「主机」或「主机/组织」（如 `github.com/GMISWE`，粘贴 https、ssh 或 `git@主机:组织` 地址也行），名字可空（用默认名字），邮箱必填，原地编辑、Enter 保存，「删除规则」先确认；「手工配置」只读列出 `~/.gitconfig` 里手写的 include 条目：每条一张卡，条件用等宽字体逐行列出，超长可横向滚动，旁边显示配置文件和身份（窄窗排在条件下方）。此页不改它们，与它们重复的规则会被拒绝。没有默认身份时节顶提示提交会失败；git 低于 2.36 且有按远程地址的条目时提示规则不生效。`pf doctor` 的 `git identity` 行查同样的事。
- 设置 › 主机 › 健康检查（`src/renderer/settings/SettingsHealth.tsx`、行组装 `packages/ui/src/settings/health.ts` 和 `settings/health-view.ts`、读取 `settings/health-client.ts`，主机侧 `packages/host/src/host-health.ts`）：左栏「此主机」之后一页，只读。「开始检查」让主机跑一次 `pf --json doctor`（与终端里的 `pf doctor` 是同一份判定），并显示 Harness、Node、npm/GitHub 下载源、新建文件权限、AIHub 与 Station 的 systemd 状态和启用情况、是否有 hold 或未完成的主机操作、内置 Tailscale 节点的登录/证书域名/Serve 状态，以及状态目录和安装目录磁盘的容量占用（不显示挂载路径）；Linux 客户端另有「此电脑的应用沙盒」（见「Linux amd64 桌面客户端」）。结果分两块，按检查读的对象归属：「主机」和「工作空间」；每行恰在一块，归属清单由 `test/health-rows.test.ts` 钉住，页面和 doctor 共读 `packages/contract/src/health.ts` 的检查清单，新增或遗漏一项都会让归属测试失败。有「需要处理」或「提醒」的块展开，块里的「正常」「未检查」各收成一行。每行有状态、中文标题、命名连接的「连接 xxx」、一句中文和修法：跳到能修它的页面（Git 与 GitHub 的提交身份、Harness 的安装节、连接、工作空间）或「复制命令」。「项目要求的主机工具」与「步骤的 PATH」逐个工具列出（doctor 的 `items`）：提示里有反引号命令 →「复制命令」，其余那句话里带上仓库写的安装提示。磁盘用量超过 70% 是「提醒」，到 95% 是「需要处理」。「Harness 用的 Node.js」一行写 PATH 上的 node 与 npm，不满足时提示按 Node.js 官方说明安装或更新。「新建文件的权限」一行报主机的 umask。doctor 的原文收在「原文」里（`Cell` 显示为「连接」），带「复制」。手机上只列「需要处理」和「提醒」，每项一句中文和跳转按钮，没有分块、正常项、原文和复制命令。页面不自动检查；上次结果由主机保存到它重启，检查中每秒读一次 `GET /api/host/health`，可「取消」。检查失败写原因，输出末尾在「详情」里。主机没有这个接口（404）时写「此主机的版本还没有健康检查，请先更新主机。」。测试：`test/health-rows.test.ts`、`test/settings-health.spec.ts`、`test/mobile-settings-health.spec.ts`。
- 反馈（`src/renderer/feedback/`：`FeedbackDialog.tsx`、`feedback-client.ts`、入口用的 `context.ts`；设置页 `settings/SettingsFeedback.tsx`；主机侧 `packages/host/src/feedback.ts`，即主机进程里的 `pf feedback`）：反馈直接提成 polyforge 仓库的公开 GitHub issue，由用户在 GitHub 上用自己的账号提交。入口有会话页底部一行的「反馈」、工单详情「执行步骤」标题栏的「反馈」、失败步骤（门禁失败或最后一个事件是步骤失败）记录栏的「反馈这个问题」、任何报错卡片展开「详情」后「复制」旁的「反馈这个问题」，以及 设置 › 帮助与反馈（「反馈问题」和「我的反馈」）；手机上同样有。对话框「反馈问题」先写明「将公开发布到 GitHub」，再请主机收集草稿（`POST /api/feedback/preview`，带上入口知道的工单、AIHub、步骤、工作空间、报错原文与错误码），逐项列出将写进 issue 的内容（版本、系统与容器引擎、工单与步骤、最近事件、报错信息等），每项可展开「查看」、取消勾选或「删除」；「附上聊天内容」（会话页是这个会话最近 20 条消息，工单是步骤 agent 的对话）和「附上代码改动」（工作空间里的 `git diff HEAD`）默认不勾，勾上后重新收集。「发生了什么」必填（第一行是 issue 标题）、「期望是什么」可选；截图在 GitHub 页面上直接粘贴。「到 GitHub 提交」（`POST /api/feedback/issue`）拿到预填链接后在新窗口打开 GitHub 的新建 issue 页面（桌面 App 交给系统浏览器，只放行这个地址和「我的 issue」列表：`main/workstation-url.ts` 的 `isFeedbackIssuePage`），完成页留一个「没有打开？点这里到 GitHub 提交」的链接；正文太长时链接里只放前一部分，其余内容复制到剪贴板并提示粘贴到正文末尾，复制不了就在完成页列出来手动复制。内容像密钥时不生成链接，写明是哪一项。「我的反馈」是一个链接，打开用户自己在 GitHub 上开的 issue 列表；主机不记录反馈。没有连接主机时不显示任何入口。测试：`test/feedback.spec.ts`、`work-items.spec.ts` 的反馈一例、`test/workstation-url.test.ts` 的放行地址。
- 内置 AIHub（`settings/SettingsAihub.tsx`）：设置 › AIHub 列表第一行是「内置 AIHub」（默认 Cell 的身份是 builtin 时），状态来自工作空间索引的缓存；详情只有地址和默认 Cell 的运行参数。恢复、删除、清空数据在主机管理对话框里。工作空间里内置 AIHub 的项目下有「新建项目〈目录名〉并绑定」：目录名可用作项目名时一键完成，否则（或想换名）原地输入名称，Enter 新建并绑定；主机先在内置 AIHub 新建项目（自己成为维护者），再绑定到这个工作空间，哪一步失败就写明哪一步（项目已建但未绑定时，勾选上方列出的项目即可重试）。
- 设置 → 工作空间（独立的设置页）原地编辑：名称在原处改、Enter 保存；「启用」开关即时生效；每个运行中或降级的 AIHub 的项目勾选即保存（候选来自对应 AIHub；读不到列表时手动填写、Enter 保存），主机逐个校验项目、按绑定版本写入项目节并初始化记忆策略；未通过校验时勾选退回并写明原因，配置已变化时提示刷新后重试。清空一个 AIHub 的项目即解除映射，即使这是该 AIHub 唯一的工作空间（AIHub 变为未绑定）。同一个 AIHub 里一个项目只能绑定一个目录：已绑在别处的项目注明「已绑定到工作空间 X」，勾选时显示「项目 X 已绑定到工作空间 Y」，并给出「从 Y 解绑后绑到这里」（内部两步：先从 Y 解绑，再绑到这里，中途失败时项目处于未绑定，可直接重试）。详情分三个页签「基本信息 · 项目绑定 · 维护」（`section: 'maintenance'` 打开「维护」，手机上不分页签）。列表栏 240px：先列启用的工作空间，末尾「＋ 添加工作空间」（打开侧栏「+」的同一个对话框，盖在设置上；关掉对话框后设置停在新工作空间，dev.30 S12），再是「已停用」和「未登记」两小节；停用的用详情里同一个「启用」开关重新启用（K19）；页头右侧「刷新」重读整个工作空间索引（K20）。详情页的「维护」节「重新初始化」对每个映射的 AIHub 各初始化一次（没有映射时跑一次），全部回答前按钮不可用，失败的一行可单独重试（侧栏「重新初始化」打开这里）。「维护」页签末尾的「注销工作空间」见上节「工作空间」。列表里每个工作空间的副标题和详情页头都是它在主机上的路径。pf 有映射但未登记的目录在「未登记的映射」里各有「登记此目录」，打开添加对话框并填入该目录。设置 › AIHub 的「详情」页签：标题是「AIHub <ID>」加状态徽标，下面「连接」节逐行列出地址、机器 ID、心跳、工单执行、有效并发上限、配置文件（K26）和「AIHub 密钥」（新密钥由 AIHub 校验后写入对应连接节，设置读取不返回密钥，提交后输入框立即清空）；工单运行与排队数已挪到大盘（Q12）。「工单执行」在 pf 不让这个 AIHub 执行工单时写明原因：没有映射工作空间时行内有「去工作空间映射 ›」（S11），执行引擎未运行时说修正页顶原因后自动恢复。「运行参数」一节（连接并发上限、全主机共用的单步超时和停滞／空闲超时；UI-COPY 前叫「AIHub 配置」「AIHub 并发上限」）不能改时在节下写明原因（未连接 / 此 AIHub 未运行 / 主机未报告）。「工作空间映射」每行带「编辑 ›」跳到那个工作空间。非默认 AIHub 的页末「危险操作」有次要小按钮「移除 AIHub」：确认框三条要点，确认后主机停止该连接、移除该连接的配置节和对应工作空间映射，状态目录保留；Cell 仍有工单、排队提交或运行中的任务时 pf 拒绝，原因（pf 原文折叠在「详情」里）留在确认框内；成功后提示「已移除 AIHub <ID>，本机历史保留。」并回到 AIHub 列表。
- 设置 › AIHub（dev.31：桌面上「连接」「项目」「用户」并成一页，`SettingsPolyforge.tsx`）：左边 AIHub 列表（没有可见标题，导航的可访问名仍是「AIHub 列表」，工作空间页的「工作空间列表」同理），每个 AIHub 左侧的 ⌄/› 折叠或展开它的项目（默认只展开选中的那个），点项目即切到「项目」页签并打开它；右边顶部是这个 AIHub 的页签「详情 · 项目 · 用户」（「用户」只在主机的密钥是它的管理员时出现）。「项目」页签：左边选了项目就显示这个项目，没选就列出这个 AIHub 的项目和「＋ 新建项目」。项目页（手机上是 设置 › AIHub › 项目）：读取状态用一行「正在读取项目…」或一句错误；AIHub 不接受此连接的密钥（`AUTH-401`）时分组下有「更换密钥 ›」，跳到这个 AIHub「详情」里的密钥框（S13）；移除成员、删除仓库的入口是行尾的 plain 小按钮，与角色下拉、地址拉开（K18），确认框写清后果，被拒时原因留在框内。
- 设置 › AIHub 的「用户」页签（`SettingsUsers.tsx`，owner W:859；手机上是 AIHub 组里的「用户」页）：只在主机的密钥是这个 AIHub 的管理员时出现（设置打开时 `GET /api/settings/users` 读每个 AIHub 上的本人），`openSettings('users', { cell })` 对非管理员落在「详情」。列出该 AIHub 的用户，桌面上每人一行（显示名后接 ID、人/机器、角色、密钥数、邮箱，太长省略；手机上分两行），列表末「＋ 新增用户」原地填显示名、类型、邮箱（人类必填）、角色；每行「发密钥」把新密钥显示在行下，只显示这一次，「复制」「我已保存」，收起后页面不再保留明文。
- 两种 Harness 共享 `/api/sessions`、会话详情与删除未用会话、`/api/agent/new` 的 `ensure_session`，单会话的 `prompt`、`abort`、`lease` 路由，以及页面事件流 `/api/stream`。Claude Code 是否可用只看主机的 Harness 安装状态（`GET /api/harnesses`，连接时读一次，之后随每次安装状态的读取更新）：已安装，或已安装且正在更新，才能运行；读不到时 Claude 会话只能查看历史。未知 Harness 可查看历史。
- Android 应用里的主机页面（`mobile-shell.ts`：桥的 `platform: 'android'`，或 UA 带 `PolyforgeAndroid/`，`<html data-shell="android">`）：返回键按浮层栈逐层后退（对话框、弹层、菜单、抽屉、面板、详情的「返回列表」、数据页，最后交给应用）；顶栏工具是工单、团队消息、文件、终端和主题按钮（触屏上各 36px 宽，polyforge#366、#409；文件和终端在手机上是铺满宽度的面板，返回键关闭），抽屉是工单、记忆、工作流（手机上只读）、AIHub，底部是设置（dev.30 M-NAV；没有「数据迁移」，迁移在电脑或平板上从工作空间「⋯ → 导入」或添加工作空间时打开）；顶栏左边是与桌面同样的主机菜单（owner 12-05「乙」，`app-hosts.ts` 的 `phoneHosts()`）：每次打开读 App 保存的主机（App 列表的顺序，名字和第二行地址都只显示短名，不带 tailnet 后缀，Mac 应用的主机列表也一样；当前主机打勾，离线／被拒绝的写 App 给的原因，移除了本机的写「已移除」并提示在「添加主机…」里重新配对），点一台由 App 先登录再换页，失败时本页不动、提示 App 给的原因（App 的调用意外抛错时提示「切换主机失败：<原因>」）；「添加主机…」回 App 自己的主机列表（扫码配对、添加只在那里）；dev.30 之前的 App 没有这三个桥接成员，不显示这个菜单；打开设置的各个入口与桌面相同（dev.30 M-NAV）：不指定页的（抽屉底部「设置」）打开设置的分组列表，指定页的（工作空间「⋯ → 重命名」、数据页「设置 Polyforge」、没有可用 Harness 时的新建会话等）直接到那一页（手机两级设置见 M-SETTINGS 一段）；记忆页在手机宽度下是「列表 → 详情」两级。底部（polyforge#366）：页面经桥的 `onBottomInset` 声明自己留底后，App 把 WebView 铺到导航栏下面并告诉页面导航栏高度（键盘遮住时为 0），页面把它和浏览器的底部安全区（iPhone App、PWA 的横条）合成 `--pf-safe-bottom`（`style.css`），原来为横条留的底部内边距都改读它；`.app-shell` 底部这一条按上面内容的底色填（会话页或侧面板打开时为 `--surface`，数据页为 `--canvas`，`data-foot`），所以输入区的底色一直铺到屏幕底边；没有声明的页面（rc.1）App 仍在导航栏上方结束。手机完整会话页的 Harness／模型／思考控件行贴着安全区上沿，不另留底部空白；键盘弹出时随输入区留在键盘上方。
- 配对二维码（设置 › 主机 › 对外访问 › 手机：对外访问显示「手机」和默认折叠的「高级」（安卓 App 签名证书）；主机的 Tailscale 状态在健康检查里。「手机」区分只打开页面的网址码和免输密钥的配对码，并列出已添加的手机。说明在「了解更多」里。`openSettings('remote', { section: 'devices', focus: 'pair' })` 到「添加手机」；添加在电脑上做，手机仍可移除已添加的手机；`settings/SettingsDevices.tsx`；规则在主机侧 `packages/identity/src/devices.ts`，见[主机服务说明](../station/service.md)的 Paired phones 段）：码是 `<origin>/app/pair#v1.<ticket>`。`/app/pair`（`PairLanding.tsx`）与粘贴配对链接（`browser-pairing.ts`）只认这一种片段。手机浏览器要用主机的 ts.net 地址（主机安装时由 hostop 配好 `tailscale serve`）打开此页再生成二维码。测试：`test/settings-devices.spec.ts`、`test/pwa.test.ts`。
- 每个主机页面只有一条长连接：页面事件流（`GET /api/stream`）。会话窗格的订阅（同时最多 4 个）和终端都是这条流上的通道，用短请求打开、关闭和输入，所以 HTTP/1.1 下也不会占满浏览器对同一主机的 6 条连接；同一主机开多个页面（浏览器标签）时各有各的流。流断开时，每个窗格按下面的恢复流程重新订阅，新订阅共用重新建立的一条流；终端不随旧流结束：主机让它继续运行最多 30 分钟，页面在新流上把它接回来（见下方「终端」）。
- 主机里有进程因超出内存上限被系统结束时（主机发 `host-memory` 帧，见 station/service.md「Event stream」），开着事件流的窗口各弹一次提示：「主机内存不足，结束了一个进程。」（句子在 `WORKSTATION_COPY.resources.oom`）同一次结束只提示一次；没开会话订阅或终端的窗口收不到。
- 往上翻看历史、离最新一条超过约四分之一屏时，消息列表下方正中（输入框和待发列表上方）出现圆形「↓」按钮（读屏名「回到最新消息」，桌面 36px、触屏 44px），点它平滑滚到最新一条，到底后消失；这期间有新消息或回复在流式输出，按钮右上角加蓝点（读屏描述「有新消息」）。手机上到底后按钮已消失，继续上拉才是刷新（polyforge#382）。
- 打开空闲历史不会启动 Agent。发送前等待订阅的 `connected`。断线后执行有界重连，恢复时检查 lease、重读历史，并读取仍在运行的会话快照。会话和草稿保持原位。超出重试预算后，在消息列表顶部继续下拉即刷新历史（与会话列表同一手势和细指示，没有刷新按钮）；手机上最新的一端在底部、顶部是「加载更早记录」，所以改为已在最底部时继续上拉、过 64 px 松手即刷新（底部细指示「继续上拉刷新」→「松开刷新」→「正在刷新…」，不到 64 px 松手不刷新，polyforge#336）。会话在自动重连时，手机靠近消息底部会显示「连接中…」，不会因再次上拉而同时发起重读；手动刷新失败后可以再次上拉，若自动重连仍在进行则继续显示连接状态。刷新时除了重读历史和运行状态，还会断开这个会话的 watch 再重新 watch（看上去连着、其实已经收不到事件的情况，例如手机睡眠或换网络后没触发 visibilitychange）：主机保留日志时带原 token 续传，流式回复保持原样；否则按加入进行中回复的方式补上已有的文字。页面在 `pageshow`（从往返缓存恢复）、`online` 时也重新 watch，`focus` 或回到可见时若离开了 20 s 以上同样重新 watch。发送回执丢失时，先刷新并核对历史，再决定是否手动重发。
- 每条消息下方的操作同 Pi Web：用户消息为「复制 · 从此处编辑 · 新会话 · 时间」，回复为「复制 · 时间」（时间只在一轮最后一条回复下；每条回复的「复制」都在正文下方这一行里，不浮在正文上，polyforge#385），按钮在悬停或键盘聚焦时出现；手机没有悬停，点按这条消息显示，再点一次或点别处收起，按钮隐藏时点按落在消息上而不触发按钮，键盘聚焦仍显示，时间常显；手机上（polyforge#318，`session-time.ts` 的 `quietTimes`）离上一个显示出来的时间不到 10 分钟的提问和答复不写时间，点按时随操作一起出现，这样的操作行平时不占一行（按钮仍可用键盘聚焦）。「新会话」从这条消息之前分出独立会话，在同一窗格新开标签（`fork`，按历史行 id）。「从此处编辑」把消息原文放进输入框，发送后在同一会话内从这条消息之前继续（`prompt` 带 `editOf`）：Pi 由主机在原生会话树里换到新分支，Claude 以 `--resume-session-at` 截断续写，被替换的轮次留在原生记录的旧分支上；Claude 的首条消息和压缩前的消息无法这样编辑，主机拒绝并提示改用「新会话」。会话还有后台任务在运行时（运行条里还有后台命令或子 Agent），「从此处编辑」不可点，提示写明原因（编辑会先停掉会话，后台任务随之结束）；主机拒绝的编辑在消息下写主机给的原因（中文，不带 HTTP 状态码），会话正在启动或刚停下时主机等它就绪再编辑，不再报「会话忙」。输入框上方的状态行只保留「空闲/运行中」和「总结」。会话宽度为「适度」或「窄」时，输入框上方的分隔线、提示、信息行和输入框与消息列同宽、居中。
- 在设置里保存 Harness 相关设置（连接、模型、默认值、启用停用、Effort 档、Harness 安装与登录）后，所有打开的会话立即重读 Harness、模型与 Effort 选项（主机同时丢弃各会话 30 秒的目录缓存）；关闭设置时再同步一次。
- 设置 → Harness（`SettingsModels.tsx`）：左边列出 Pi 和 Claude Code（dev.29 的列表，dev.31 起；手机上是一张卡片里的两行），右边是选中的那个，四节分在三个页签「安装与登录 · 模型 · 默认值」里（第四个页签「子代理」见下一段），作用范围「此主机」写在页标题旁，可由 `openSettings('models', { harness, section })` 直接打开到某节（及它的页签）：`install` 安装状态、`auth` 授权状态（登录）、`models` 模型列表管理、`defaults` 默认值、`subagents` 子代理、`types` 可用类型、`env` 环境变量、`instructions` AGENTS.md（会话里的「管理连接」到 `auth`，Harness 选择里的「打开 Harness 设置」到装不了的那个 Harness 的 `install`）。「默认值」里的「新会话默认权限」每个 Harness 一份，是和会话权限按钮同一张主机预设表（`GET /api/settings/session-defaults` 每行的 `permission: {requested, presets, description}`）：下拉列出五个预设（名称加强度标签），本机不可用的照列、标「（本机不可用）」、不能选，字段下写已选预设的说明（主机的话）和不可用的原因；已存的点不是任何预设时显示「自定义」；选中后 `POST {harness, access}`。页标题右边唯一的「刷新」重读本页全部内容（安装状态、Claude Code 登录、主机设置与模型目录、连接、默认值），各节没有自己的刷新。主机没替换操作者自己的 skill 目录时（`GET /api/settings` 的 `issues.skill`，Harness 会话读的 skill 链接），本页页顶的提示位写明。「安装状态」：进入 Harness 页、窗口或设置弹框重新获得焦点时自动重读（`GET /api/harnesses`；首次读取之后的重读不再显示「正在检查」），安装中自动轮询并显示「正在安装… 已用 N 秒」（主机给的 `startedAt`）。安装或更新失败时，状态下面是主机给的一行原因（`error`），旁边「复制详情」复制原因和主机给的 `detail`（失败的步骤、错误、npm 输出末尾，已脱敏）。失败原因是 Harness 用的 Node（行的 `offerNode`：PATH 上没有 node 或 npm，或 node 低于该 Harness 的 `engines`）时，下面写出 PATH 上的 Node.js 版本和位置，并给「安装 Node.js」（`POST /api/harnesses {node:'install'}`）：主机把 nodejs.org 的当前 LTS 装到 ~/.local，作为默认版本，要换版本请自己用 nvm 等并把选定的 node 链接到 ~/.local/bin/node；安装中按钮写「正在安装 Node.js…」并自动轮询，装好后写版本、可「重试安装」，失败时写主机的原因和详情。「更新到最新版」（下载图标；未装好时是「初始化」）左边的「npm 源」下拉是主机共用的安装源，Pi 和 Claude Code 两页显示同一个，选了立即保存，安装或更新进行中不可改，当前地址在它的悬停提示里：npmmirror（默认）、官方 registry.npmjs.org 或自定义 https 地址（选「自定义地址…」后地址框出现在安装状态行下面，Enter 保存，× 或 Esc 取消；页面先查 https，主机再规范化并保存，保存后下拉显示「自定义：<主机名>」；拒绝时显示主机的原因）。
- 设置 → Harness → Pi 的「安装状态」在 Pi 就绪时多一行扩展状态（`GET /api/harnesses` 的 `piExtensions`，随安装状态一起重读），三种：「子代理、后台任务 · 已启用」（主机自检通过）；「子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）」；「子代理、后台任务 · 降级：<原因>」（自检失败或启动时降级，红字，原因整句显示、可折行）。主机没给状态时不显示这一行。
- 设置 → Harness → 某个 Harness 的「子代理」页签（polyforge#314 起不再是独立的设置页；`SettingsSubagents.tsx` 的 `HarnessSubagents`，页签打开时读一次 `/api/settings/subagents`，切换 Harness 不重读；分「子代理」（这个 Harness 自己的开关、数量、模型）和「可用类型」两节，不另标作用范围（和页相同）；读取中显示「正在读取子代理设置…」，读失败一句原因加「详情」和「重试」；主机说明只读原因时在页顶写一次）：Pi 的「子代理」节有「启用子代理」（默认开；关后新会话没有 Agent 工具，运行中的会话不再派新子代理）、「子代理数量」（每个会话同时运行的上限，1–32，默认 20，每个约 110 MB；原地编辑回车保存，越界或非整数红字说明且不发请求）、「子代理模型」（「跟随父会话」或「主机默认回退链」；下方写明实际模型，即回退链首个可用的 Pi 模型，回退链未配置或没有可用的 Pi 模型时写明沿用父会话模型；选回退链时给「去主机默认回退链 ›」）。Claude Code 的「子代理」节：「启用子代理」（默认开；关后新会话不能派子代理，运行中的会话重开后生效）、「子代理数量」（留空=Claude 默认 20，1–32）、「子代理模型」（「沿用 Claude 默认」/「跟随父会话」/「主机默认回退链」；后两者为严格模式，忽略调用和类型里的模型），「了解更多」里说明子代理不能再派子代理等规则，末行列出 Claude Code 可用的自定义类型。「可用类型」一节（`SettingsSubagentTypes.tsx`，自定义类型两个 Harness 共用同一份文件，文件在主机 `~/.pi/agent/polyforge/agents/*.md`，目录在「了解更多」里）：每个类型一张卡，只列这个 Harness 能用的（内置类型只在 Pi，自定义类型按它给哪个 Harness 配了工具，无效文件两边都列，带每条错误和文件名），列表末尾「＋ 新建类型」打开编辑对话框，默认工具按当前 Harness 预填（名称、说明、系统提示词、模型、给 Pi 用的工具与可选模型/思考档位、给 Claude Code 用的工具与可选模型、worktree），卡上「编辑」「删除」（先确认，失败原因留在确认框里），主机按字段返回的错误显示在对应字段下。手机上类型只读，写「在电脑上编辑自定义类型。」。dev.26 之前的主机没有这个路由，页签写明「此主机版本没有子代理设置，请先升级主机。」；主机没有这个 Harness 的值时写「此主机版本没有 <Harness> 的子代理设置，请先升级主机。」
- 设置 → Harness → 某个 Harness 的「环境变量」页签（polyforge#326；`HarnessEnv.tsx`，页签打开时读一次 `/api/settings/harness-env`，普通变量带值，名字像密钥的只有变量名；作用范围「此主机」，整台主机共用）：Claude Code 的变量就是它自己 `~/.claude/settings.json` 的 `env`（在终端里直接运行 `claude` 也生效），Pi 没有自己的环境变量配置，变量存在主机上、由主机启动 Pi 的会话、步骤和任务时带上（终端里直接运行 `pi` 不带）；两段说明之后写明「新开的会话和新派发的步骤生效，运行中的会话重开后生效」和「这些值对该 Harness 的所有会话和步骤可见，包括密钥」。每个变量一张卡：普通变量直接显示值、原地明文修改（按 Enter 即替换），没有「显示」；名字像密钥的（含 TOKEN、KEY、SECRET、PASSWORD、PASSWD、CREDENTIAL、AUTH，不分大小写，规则是 `@polyforge/contract` 的 `secretLikeName`，主机和页面共用）值默认遮住（输入新值按 Enter 即替换），「显示」单独向主机读一次这个值、再点「隐藏」遮回（切走页签或换 Harness 也遮回，明文不留在页面里）；「删除」先确认；网关的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 标「由「授权状态」的网关管理」，手工写进 settings.json 的认证变量（没有网关标记时的 `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL` 等）标「认证变量：在「授权状态」或直接在 settings.json 里管理」，不给任何按钮（「授权状态」对这种文件同样让用户在原处管理），polyforge 自己设置的变量（手工写进文件的 `PATH`、`PF_*` 等）标「由 polyforge 设置，不能在这里修改」，都不能显示或修改（最后一种可删除）。列表末尾「＋ 添加变量」原地展开变量名和值，值默认明文输入，名字一像密钥就改成遮住输入（变量名只能含字母、数字、下划线，不能以数字开头；已有的名字请直接改值），每个 Harness 最多 64 个。写入带读到时的文件版本，主机拒绝时原因写在原处并自动重读列表。主机读不了文件（不是合法 JSON、`env` 不是字符串表）时只红字写明原因和「此页不会改动这个文件」，给「重新读取」，不给任何修改。手机上这个页签只写「环境变量请在电脑上编辑。」，不读取、不显示变量。rc.1 之前的主机（含 dev.31）没有这个路由，页签写明「此主机版本没有环境变量设置，请先升级主机。」
- 设置 → Harness → 某个 Harness 的「AGENTS.md」页签（polyforge#334；`HarnessInstructions.tsx`，页签打开时读一次 `/api/settings/harness-instructions`；作用范围「此主机」）：一个文本区编辑该 Harness 的全局指令文件——Claude Code 是 `~/.claude/CLAUDE.md`，Pi 是 `~/.pi/agent` 下 Pi 实际读的那一个（依次找 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`，都没有就是 `AGENTS.md`），页面写出文件路径。说明写明「这台主机上该 Harness 的所有会话都会读到（在终端里直接运行也读）；工作项步骤不读。保存后对新开的会话生效，已在跑的会话不变。」。文件不存在时文本区空白、写「还没有这个文件，保存即创建。」。「保存」在有改动时可点，带上读到的版本；文件在别处改过时主机拒绝（409），原因写在原处，草稿保留，给「重新读取」（放弃草稿、读回文件）。主机编辑不了的文件（不是 UTF-8、超过 256 KiB、不是普通文件、读不了）只红字写明原因，给「重新读取」，不给文本区。手机上这个页签只写「AGENTS.md 请在电脑上编辑。」，不读不写（主机对配对手机的会话也拒绝，403）。rc.2 之前的主机没有这个路由，页签写明「此主机版本没有 AGENTS.md 设置，请先升级主机。」
- 设置里的值都原地编辑（`settings/inline.tsx`）：点值即编辑，没有编辑/保存/取消按钮；Enter 保存（转圈后闪对勾），不合法不保存并在原处红字说明；有改动时末尾出现 ×，点 × 或按 Esc 撤销（此时 Esc 不关设置）；焦点离开字段或字段组即取消，组内切换、切到别的窗口不算；一组字段（如连接的名称、协议、地址、Key）整组保存与撤销，主机拒绝时原因写在它指明的字段下，没指明或组里没有该字段时写在组末；开关、下拉、单选、多选改了即生效，主机拒绝时回到原值并显示原因；密钥只显示「已配置」，输入新值按 Enter 即替换；新增是列表底部「＋ 添加…」原地展开的空白组。只有危险操作的二次确认、添加远程主机的 SSH 向导和系统原生对话框仍是弹框。设置对话框（`SettingsView.tsx`）：导航表是 `settings/nav.tsx` 的 `settingsNav`，桌面与手机共用一张表；桌面的版式见上文「设置的版式」（dev.31 起恢复 dev.29 的布局：左栏一级 5 项，界面、主机在页内列出各自的页，AIHub 的连接、项目、用户是页签）。没有底栏和「完成」，× 或 Esc 关闭；改动在原处出✓，按钮动作的结果写在按钮下。页面统一用 `settings/ui.tsx` 的共用件：页标题 19/500，二级列表旁的对象标题 16/500，节标题与正文同大（界面的中等字重，作用范围（本设备／此主机／AIHub〈名〉· 团队共享／外部账号）在页标题旁小字写一次，导航表 `nav.tsx` 的 `scope` 声明每页的默认值，节只在不同时旁边再写；「此主机」页标题已经说了，不再写；手机进到对象一层时写在对象标题旁）；行是 dev.29 的排法（标签和说明在左、控件在行的右端、行间细线），只读信息是灰色标签的紧凑行；内容多的页用 `PageTabs` 分页签；可编辑文本常显浅边框。页顶只有一个提示位（本页的读取态、引擎未运行等，多条时「另有 N 条」）。`openSettings(page?, { host, cell, project, workspace, harness, focus, section })` 打开到指定页和位置（不给页时回到上次看的页，记在主机界面状态 `settingsPage`）。滑块拖动或按方向键时立即显示新值，停下 300 ms 后只写一次，只这次出✓。手机上（`mobile-shell.ts` 的 `onPhone`）设置铺满整屏、分两级（dev.30 M-SETTINGS）：第一级按同一张导航表列出各组的页（界面、主机、AIHub 在组名下，其余是无标题卡片，行高 48px），第二级是页面，头部是「←」和页名，下一行小字写路径（设置 › 界面）；←、Esc 和手机返回键逐级后退，在列表上关闭设置；`openSettings()` 不给页时手机上打开列表，给页时直接到该页。第一级的行右侧写该页的摘要值（`settings/nav.tsx` 的 `summary`：外观的主题、终端的字号、此主机的名称、Harness 已安装几个、AIHub 连接与工作空间各几个），只用设置已读到的数据，读到前不写；桌面导航不显示（dev.31 PHONESET）。列着对象的页（Harness、AIHub › 连接、项目、工作空间）在手机上再深一级（`settings/ui.tsx` 的 `useDetailLevel`）：页面先是列表，点一行进入该对象、铺满整屏，头部是对象名，下一行写到该页的路径（设置 › Harness、设置 › AIHub › 项目），页头的说明与「刷新」只在列表一级；←、Esc 和返回键先回到列表并聚焦刚才那一行；对象被删除或移除后回到列表；`openSettings` 指明了对象（`harness`、`cell`、`project`、`workspace`，或 Harness 的 `section`，见 `nav.tsx` 的 `detail`）时直接到该对象。手机上的行：开关、只读值、按钮与标签同一行靠右，文本框、下拉、滑块、分段选择放在标签下整行，说明在标签下；控件高 44px，输入框文字至少 16px（iPhone 不会放大）；页标题与头部同名时不再重复。会断开这台手机的操作（关闭对外访问、退出 Tailscale、移除这台手机）手机上照样能做，确认框多一句「这台手机会断开。」（owner Q1）；App 里的「此主机」没有「退出此浏览器」（登录归 App 管）。手机上页内的确认框是屏幕底部整宽、两个键并排，其他对话框（编辑、向导）铺满整屏；只在悬停时才有的说明（npm 源、子代理类型的完整模型名、项目被哪个目录占用）直接显示。
- 设置 → Harness 的「授权状态」：Pi 先列自己的服务商授权（已存的 API Key 原地替换，OAuth 在 Pi 中管理），列表末尾「＋ 添加 API Key」原地展开预设服务商与 Key（S9）；然后是每个已存连接一张卡，最后「＋ 添加连接」原地展开第三方网关的表单。Pi 的第三方 API 可选 OpenAI 兼容（Chat Completions）、OpenAI Responses、Anthropic Messages 三种协议（写入 Pi `models.json` 的 `api`）；Claude Code 只有一个 Anthropic 网关，它的登录块「Claude Code 登录」未登录时「开始登录」是本页唯一的主按钮，已登录时「重新登录」是次要按钮，登录进行中「提交」是主按钮。连接卡上「测试连接」由主机按协议用已存的 Key 请求网关的模型列表，失败时写明原因；「删除连接」在卡片末尾单独一行（小号、无边框），先确认，主机拒绝时原因留在确认框里（框已关就弹提示）。填好地址和 Key 后「读取模型列表」由主机代读网关的模型列表（可搜索、可多选，默认不选；列表报告的上下文长度和图片输入预填，之后可改），读不到时写明原因并可手动输入模型 ID；新连接添加时只引用读列表时交给主机的 Key，不再传一次。「模型列表管理」里每个已配置连接一张卡，卡上「选择模型」打开同一列表（用已存的 Key），勾选即添加、取消勾选即移除；原生模型目录只读，默认折叠。被默认值或主机默认回退链引用的模型拒绝停用或移除时，原因下面给「去默认值 ›」「去主机默认回退链 ›」（S10）。路由见 [主机服务说明](../station/service.md) 的 `/api/settings/connections` 段。
- 设置 → Harness →「默认值」的「主机默认回退链」（`settings/SettingsDefaultChain.tsx`，polyforge#316 取代能力档页）：`config.toml` 中 `[host]` 的 `default_models`（Harness 页标题旁已标「此主机」，本节不另标）。步骤的工作流和工作空间都没给它模型时，按顺序尝试这里的模型；未配置时标「未配置」。「添加模型」从主机已配置的模型连接里多选（可搜索，按勾选顺序追加），顺序可拖动或用方向键调整；没有模型连接时提示先去「安装与登录」配置（「去安装与登录 ›」）。每个候选的「删除」是小号无边框按钮，先确认（主机拒绝时原因留在确认框里）；调整顺序被拒时原因写在被移动的那一行下；删除最后一个模型时回退链恢复为未配置（移除该键）。候选按模型名和连接名显示（如「gpt-6.2-sol · gmi-sub2」，带 effort 时加「· 思考 高」），不显示 `pi:<provider>/<id>`，按钮名称、读屏播报和提示也一样；连接已删的候选显示模型 ID（`/` 后面一段）和「未在已配置的模型中」。搜索仍可按 ID、模型名或连接名匹配。这条显示规则只写在 `model-label.ts`（`candidateName`、`candidateText`）一处：工作流页的「本机模型」、任务和工单详情的「模型」、右侧栏的「当前派发」、下次派发设置也用它（没读到主机模型目录时只显示模型 ID，Claude Code 的模型加「· Claude Code」），都不显示 `polyforge-<uuid>`。「回退链怎么用」收在节内的「了解更多」里。Harness →「默认值」在主机只给了值、没给选项时，只读显示模型 ID（非托管连接时加「· 服务商」），托管连接的内部键 `polyforge-<uuid>` 不显示。模型 ID 可以含冒号（如 `qwen3:32b`），pf 只把最后一段是 effort 名（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）的读作 effort，所以 ID 以这样一段结尾的模型不能作为候选，选择器下方列出它们。路由见 [主机服务说明](../station/service.md) 的主机默认回退链段。
- 界面可回答主机通过事件流提供的确认、选择、文本输入和编辑请求。过期请求无法再提交，回执未知时保留提示。主机未向桌面提供的请求无法在此回答，界面提示「未显示时可在此停止」。点击「停止」后等待主机确认。若后台任务阻止停止，桌面会列出受影响的任务，它们结束后才能停止（Pi 的后台任务可在运行列表的详情里单独停止）。停止后会话显示「已暂停」，点「恢复」重新连接同一会话的运行时。事件流断开（自动重连中或重连用尽）不在会话区提示，由页面顶部的连接状态条显示（见下条），其「立即重试」与在消息顶部下拉刷新相同；会话区只提示会话本身的问题（AI 进程退出、发送失败、主机拒绝等）。
- 页面顶部只有一个连接状态条（`ConnectionBar.tsx`，手机、Mac 应用、浏览器同一组件，位于工具栏下方居中）：任一到主机的链路（事件流、短请求、各会话、各终端、安卓应用的恢复、系统网络）断开超过 2 秒才显示「网络断开，正在重连…」和「立即重试」（只有短请求没回应、事件流等其余链路都好时等 5 秒：移动网络上一个请求常卡几秒，事件流靠重传还在），有待发消息时附「n 条消息待发送」；2 秒（只有短请求时 5 秒）内恢复不显示；恢复后显示「已重新连接」约 2 秒后消失。各处只向 `shared/connection-status.ts` 报「断开 / 恢复」，不自己画断线提示：一次读取没有得到主机的回应（连不上、自己的时限用完、主机前的代理 502/503/504 不带主机的 JSON；`host-login.ts` 的 `connectionLost`）时，读它的地方（会话区输入框上方、侧栏的会话列表与工作空间、侧栏的工单与任务、工单页、记忆页、设置各页、团队消息、工作流各页、文件面板与预览、运行详情与子代理 worktree）不写原因、保留已显示的内容，等所有链路恢复后自己再读一次（`renderer/after-outage.ts`）；主机明确的拒绝、登录失效和结果未知的写操作照旧就地显示。传输层（`@polyforge/ui` kit/requests 的 page-transport）、页面自己发的 JSON 请求（`hostJson`）和会话文件路由（`session-upload.ts` 的 `readSessionRoute`）都经 `shared/request-links.ts` 报短请求链路：任何一个拿到主机回应，所有短请求链路一起恢复；断开期间立即重试、系统 `online`、网络类型变化、页面回到前台时立即探测，否则在 1 s、2 s 后、之后每 2 s 自行探测主机（`GET /api/web-auth`，每次 2 s 时限，不长于间隔，同一时间最多一个在飞，不占满 HTTP/1.1 每台主机 6 个连接；间隔从每次探测发出算起，不等上一次结束：长时间断网里发出的请求会卡在 TCP 重传退避里，路通后只有新发的能马上发现）；系统 `offline` 只在页面主机不是本机回环地址（127.0.0.1、localhost、::1）时算断开，`online` 时立即重试所有断开的链路。安卓应用的恢复经 `window.polyforgeClient.onConnection` 报给它，「立即重试」经 `retryConnection()` 让应用立即探测一次。它不说连接时，同一位置还承载 HTTP/1.1 下页面太多的一句提示（见「调试面板」末条）。
- 发送即显示（polyforge#324，`renderer/pending-send.ts`）：会话空闲、连接正常、待发送列表为空时，点发送后输入框立即清空，消息当即出现在会话末尾，下面写「正在发送…」；主机收下后状态消失，Harness 回显同一条消息时替换它：主机在它记下的用户消息上写明这条消息回应的是页面哪次发送（请求 ID，见下），页面只认带着这条消息请求 ID 的用户消息为回显（实时到来或历史里读到都一样，刷新后、按同一请求 ID 重发后也一样），不靠文字或先后，不会出现两条（polyforge#371）。消息存在页面按会话保存的输入状态里（`ComposerState.pending`，只在内存），切换标签页不丢，刷新页面不保留。发送中可以继续写下一条、照样发送：它进下面的待发送列表，等这条之后再发。主机拒绝时消息下写「未送达：<原因>」，给「重试」（新的请求 ID，按会话当时的状态发：空闲时是消息，运行中是引导）和「改后重发」（原文、附件、记忆引用和「从此处编辑」放回输入框，输入框里已写的接在后面）；主机收下后回合没回显就结束（运行时没启动起来、发出后立即停止）同样算未送达，原因是那条运行错误或「回合已停止」；回合干净结束、没有错误也没有回显（Pi 的 `/compact` 这类不进历史的命令）时消息直接消失。发送后切走、回合在没有视图时结束，页面不知道结束的原因，没有回显时按结果未知处理。实时到来的每条消息带着主机记下它的历史行 ID：历史读取已经有这一行时（事件流落后于历史，例如前面有代理缓冲），实时那份不再显示，历史读到的行替换同一行的实时副本，消息只显示一份、位置按历史的顺序；不再按文字对齐。回应读不出来时写「发送结果未知，刷新历史核对后再决定是否重发。」，给「刷新核对」和「改后重发」：历史里有它就消失；没有且会话空闲时转为未送达、可重试，会话还在运行时保持结果未知（运行时可能还没回显），之后回显到来仍会替换它（转为未送达后也会）。结果未知时「改后重发」不放回「从此处编辑」（那次编辑可能已生效）。顶部的会话状态不再显示「正在发送…」。
- 待发送列表（polyforge#381，`renderer/send-queue.ts`、`SendQueueList.tsx`）：不能当即发出的消息都进输入框上方的「待发送 N 条」，一行一条：类型（消息、引导、排队）、首行、需要说明时的状态和还能做的操作，只有行区滚动（最高 180px 或屏幕高度的四分之一），不把输入框挤出屏幕，桌面和手机相同。列表按会话存在页面的 localStorage（`polyforge.sendQueue.v2`，空了就删掉这个键；上一版一会话一条的 v1 队列在第一次读取时并入并删除），刷新、断线重连后照原样回来。严格按按下发送的先后送到主机：一次只发一条，前面的都送到主机、会话末尾那条已被收下，才发下一条；前一条未送达或结果未知时后面的写「等前一条处理」。每条按发送时的请求 ID（`Idempotency-Key`）发，刷新、断线或回应丢失后用同一 ID 重发，主机只执行一次；回显（带这个请求 ID 的用户消息）到来就移出列表。状态：「离线 · 恢复后发送」（会话的实时连接已断或状态条认为断开；回应丢失的写「网络中断，发送结果未知；恢复后自动重发，不会重复。」，恢复后不再核对会话状态）、「等前一条发出」；会话在跑而这条要等它结束时不写状态（polyforge#445：空闲时发的消息、排队消息〔Claude 和 Pi 一样〕、`从此处编辑`，以及运行时暂不收引导的：Claude 自己发起的一轮 `claude-self-started`、Claude 还没准备好 `claude-steer-not-ready`、Pi 正在压缩 `pi-compacting`，以及主机自己的四种：这一轮刚结束 `turn-ended`、还在启动 `turn-starting`、正在停止 `turn-stopping`、在处理别的请求或等回答 `turn-busy`，都按 `TurnRefused` 处理，不算未送达）、「正在发送…」；已交给这一轮的引导也不写状态、没有按钮（主机已收下、运行时还没回显，例如 Claude 要等手上的工具步骤做完才处理插话，可能几分钟；回合被停止而没收下的转为「未送达：回合已停止，这条消息没有送达。」，回合在没有视图时结束的转为结果未知）、「未送达：<原因>」（给「重试」，新的请求 ID）、结果未知（给「刷新核对」）。还没送到主机的行给「编辑」（原文、附件、记忆引用放回输入框，已写的接在后面）和「撤销」（从列表拿掉、不再发送）；正在发出的那条两个按钮不可点（「已开始发送，不能撤销」），按下时按这一条当时的状态判断，已开始发送的撤销不了、输入框上方提示「这条已开始发送，不能撤销。」；已送到主机的没有撤回的接口。会话空闲时出发的那条作为下一条消息出现在会话末尾（上一条）；会话在跑时引导送进这一轮，排队消息（Claude 和 Pi 都是）由页面留到这一轮结束再作为下一条消息发出，所以页面都关着时排队消息不发，重新打开后才发（Pi 原生的排队主机仍支持，页面不再使用）。主机报告的排队条数比本页送去的多时（别的页面送的，例如旧版页面交给 Pi 的排队，主机不给请求 ID），加一行「另有 N 条来自其他页面」。顶部连接条的「N 条消息待发送」是所有会话里还没送到主机的条数，点它切到等得最久的那个会话、焦点落在它的列表上。页面关着时不会发出，要等页面再打开。主机重启会清空它记住的请求 ID（只在内存里）。
- 事件流断开后会话先续传：每个会话事件带递增序号（`seq`），重连时用同一 watch 带上次的 `epoch` 与序号（`resume`），主机还保留缺的那段就只补发缺的，会话区保持原样（流式回复、运行列表、待答请求都不清空，也不重读历史）；主机已不保留（缺口太长、主机重启）才回到原来的重读历史。断开前已经流式显示的半截回复在恢复过程中一直留在原处，直到能在同一次渲染里替换它的内容到达：这一轮还在跑时是实时快照，已经结束时是含完整回复的历史读取；这一轮还在跑、但主机补不上缺口且此刻没有在写的回复（例如正在执行工具）时，是重连之后的那次历史读取（它已含写完的回复）；不先清空，所以不会出现空白，也不会和完整版并排出现两遍。主机每 2 s 发心跳，页面 6 s 收不到任何帧即判断断开（三次心跳；页面卡住过（进程被饿、标签页繁忙）时计时器会先于积压的帧触发，所以到点后再等 50 ms，期间读到任何帧就不断开；移动网络换网或休眠后连接常悄悄失效，也让运营商 NAT 的映射一直有流量）；页面回到前台、系统 `online`、网络类型变化（`navigator.connection` 的 change）时，事件流若已 3 s 没有任何帧（一次心跳加往返余量）就当场结束重开，不等看门狗（`page-stream.ts` 的 `wakeStreams`）；状态条「立即重试」和上面这些时机都让断开的链路立即重连，不等退避；事件流在有频道时意外断开即上报状态条的 `stream` 链路，页面按 1/2/4/8/10 s 退避重开事件流直到连上。
- 运行中列表（polyforge#444）：输入框上方那一行的状态文字（运行中、空闲、待你确认…）只表示会话这一轮的状态：保留原来的颜色，不带数字，不是按钮。有子 Agent 或任务在跑时，状态文字后面另有一个「后台 N」按钮（N 是在跑的条数；灰底，不随会话状态变色；读屏名称「后台：N 个子 Agent 或任务在运行」），没有在跑的就不显示；点它（或聚焦后按回车、空格）在它上方弹出浮框，浮框里是运行中列表。点浮框外、Esc（焦点回到按钮）或点开其中一项后浮框关闭；打开时条目随事件实时增减，最后一项结束时按钮和浮框一起消失，焦点在其中时移到输入框（没有输入框时移到「总结」）。手机上「后台 N」外观不变，可点区域高 44px，浮框不超出屏幕，每项高 44px。列表里子 Agent 在前（spark 图标、紫色），任务在后（终端图标、「任务」徽标、青色），各按开始时间排列（主机上报的时间，没有时用页面首次看到的时间）；浮框最高 360px，超出时在浮框内滚动。运行中的子 Agent 和其他工具调用一样收在本轮的折叠里，会话记录里不再单独展开一组（polyforge#370），这个列表是它们唯一常显的位置；结束后离开列表，卡片仍在折叠里。前台子 Agent 和没有详情的工作点击后展开所在折叠并定位到卡片。Claude 的后台子 Agent 结束了当前这一轮、在等它自己起的后台命令时（polyforge#394），这一项仍列在这里，显示「<名称> · 等待后台任务（N）」，N 是还在跑的数量，时长从开始等待算，颜色淡一档；点开后，面板最上面一节「等待的后台任务」列出这些命令的描述、已运行时长和状态，不显示输出。它再次运行时回到「运行中」，结束后从列表移走；这些命令的通知仍不进会话记录。Pi 的子 Agent 没有自己的后台命令，不会出现这种状态。带详情的工作（Pi 扩展的后台任务和后台子 Agent，Claude 的后台 Bash、Monitor 和后台子 Agent，rc.1 SUBAGENTVIEW）点击后打开详情面板：它浮在消息栏底部、输入框正上方，宽度与消息栏相同，默认高 min(60vh, 560px)，拖动顶边（或聚焦顶边后按上下方向键）改变高度，高度存在本机 `polyforge.session-detail-height`、下次打开沿用；手机上占满宽度、没有拖动边。同时只开一个，Esc 或「关闭详情」关闭，焦点回到「后台 N」按钮，按钮已随最后一项消失时回到输入框。子 Agent 卡片（运行时给了 `agent.agentId` 的）展开后有「查看详情」，打开同一个面板。Claude 的后台子 Agent 在它那一轮结束后仍列在这里，卡片显示「运行中」，结束时卡片显示结果、列表移走；主 Agent 用 SendMessage 唤醒已结束的子 Agent 时，原来那张卡片回到「运行中」（上一轮的最后一句清掉，工具调用保留），列表重新出现原来的描述，点开是同一个子会话，不另出一张 SendMessage 卡片；会话换过运行时（改权限、回退或分叉、进程退出、服务重启）以后再唤醒，主机按子 Agent 的 id 在历史里找回原来的卡片，本版本之前保存的卡片没有这个 id、找不到时，只在列表和详情里显示，也不出 SendMessage 卡片。给还在运行的子 Agent 发 SendMessage，进度归到那个子 Agent；发给不存在的对象，只是一张普通的工具卡片。SendMessage 本身从不显示成子 Agent 卡片，也不出运行中药丸。Claude 汇报的运行中后台任务里不再有的任务按已停止处理，不会一直显示为运行中。面板照 pi-web 的同一面板排（polyforge#372、#376）：标题依次是类型（子 Agent 的 Profile，如 general-purpose；任务的「任务」徽标）、名称（子 Agent 单行省略，任务的命令最多三行）、状态行和关闭 ×。状态行是状态（运行中时脉动）、耗时，右侧是任务的「停止」和「定位」（关闭面板、展开所在折叠并定位到卡片）；子 Agent 的标题和状态行在一行里，窗格太窄时在名称后折行；任务的状态行在命令下面，放不下时按钮整体折到下一行右侧。左边框是 2px 的淡色强调线，失败的运行是红色。在面板外按下鼠标或触摸（会话记录、输入框、侧栏等），或用 Tab 把焦点移出面板，面板自动关闭，焦点留在你点的地方；从「后台 N」的浮框里点另一项会切到那一项（按下「后台 N」时面板先关闭），在面板里打字、拖动顶边、选中文字不会关闭，「停止」正在等确认时也不会关闭。内容按类型分：打开或切回一个空闲会话时，若主机的会话状态报告还有后台任务或子 Agent 在跑（`background`），页面也接上这个会话的实时事件，「后台 N」和列表立即恢复（主机接上时重放仍在跑的后台工作），不必等下一轮。
  - 后台任务：日志和「停止」。日志走 `GET /api/sessions/<id>/background/<taskId>/output`，每次最多 8 KiB：先读末尾，运行中每 2 秒再读，结束后再读一次；滚到顶部或点「加载更早日志」读更早的部分（`before`），最多保留 1 MiB。Claude 的后台命令只能读到末尾 8 KiB（Claude 的 `get_task_output`），没有更早的部分。「停止」先在面板里确认，再发 `POST …/stop`；主机拒绝时写出原因，任务的结束以主机的事件为准。
  - 后台子 Agent：依次是「任务」（派给它的 prompt，超过 200px 在框内滚动）、「过程」（回复、主会话同一套工具卡片、之后的提示记为「插话」，左侧一条竖线；先显示前 25 条，其余点「再显示 N 条」）和结束后的「结果」（卡片上的结果按 Markdown 显示，没有时写「没有结果」）。记录走 `GET …/transcript`，运行中每 3 秒再读；Claude 的子会话读 Claude 写在会话记录旁的子 Agent 记录。面板底部是主会话同款的输入框（文字和发送按钮在一个框里），Pi 运行中、主机标为可插话的子 Agent 能发；Claude 的子 Agent 用「转话」（照 pi-web 的 relay，主机不改）：文字以主会话自己的消息发出——有回合在跑就作为引导，空闲就作为下一条消息——内容是「请用 SendMessage 把下面这段话原样转给 subagent <agent id>（<名称>），不要做别的：」加上原文，已结束的子 Agent 也能转（它会被唤醒）；前台运行中的子 Agent 先由主机转到后台（`POST …/background/<agentId>/detach`，Claude 的 Ctrl+B；主会话的这次调用随即返回、不再等它的结果，发送按钮的提示写明），成功后才转话——转之前先确认主会话此刻能发；没转成（主机拒绝、旧主机没有这条路由：「此主机版本不能转话前台运行的子 Agent，请先升级主机。」）或已转到后台但转话没发出，都留在「已发送的插话」里红字写原因，可「重试」或「改后重发」；拿不到 agent id 时禁用（「还没拿到这个子 Agent 的 id，暂不能转话。」）。其余禁用并在框上写原因（已结束：「本次运行已结束，不能再发送消息。」；主机不能插话：「主机不能给这个子 Agent 发消息。」）。Pi 运行中的子 Agent 可「插话」（回车发送，手机上回车换行、点发送）：发出即离开输入框、列在「已发送的插话」里，主机回应前写「正在发送…」，之后「已排队」，出现在子会话的提示里时「已送达」（polyforge#324）；上一条排队后才能发下一条，期间输入框照常可写。主机拒绝的留在列表里写「插话未送达：<原因>」，给「重试」和「改后重发」（放回输入框）；回应丢失的写「插话结果未知：…」，只给「改后重发」，之后出现在子会话里也会转为「已送达」。
  - 任务结束后面板仍开着，显示最终状态。刷新页面后重新订阅，主机重放仍在运行的工作，列表按原开始时间重建。
- 会话空闲时可在输入框工具栏选择主机目录中的模型和 Effort，发送首条消息前也可配置。手机触屏上输入框下面这一行（附件、模型、Effort、权限、用量）高 32px、按钮高 30px，选择按钮仍至少 44px 宽（polyforge#366）。运行期间控件保留当前选择并禁用。模型按钮的提示写明运行时报告的模型和 Effort，权限按钮（`SessionPermissions.tsx`）显示已请求的权限：预设名加强度标签「软约束」（「全部放行」不加），不是任何预设的点显示「自定义」；按钮的名称写明已请求和当前生效的权限，缺失值显示「未报告」。菜单标题注明「下次启动生效」，列出主机给的三个预设：全部放行（默认，Pi 和 Claude 都按原生默认运行：可直接运行终端命令，不逐条确认，并加载技能）、按需确认、防误操作；每行的说明和本机不可用的原因都是主机按 Harness 写的（`GET /api/sessions/<id>/permissions` 的 `presets`），页面不写死任何说明；不可用的预设照列，标原因、不能选。选中后 `POST {access}` 提交主机给的那个点。已请求的权限不可用时，菜单上方写主机给的原因，选「全部放行」即回到原生默认。运行中权限按钮禁用。
- 输入框旁的用量环显示主机报告的上下文用量（百分比与「已用 / 上限」tokens）。圆环和百分比按占上限的比例上色（polyforge#396，`renderer/context-level.ts`）：小于 70% 绿色，70%–90%（含两端）黄色，大于 90% 红色，用量未知时保持中性色；用量详情里的用量条用同一套阈值和颜色，浅色、深色主题都用现有的语义色。空闲会话取自 lease，运行中随事件流更新；未报告时显示「用量未报告」。点开用量环是「上下文用量」弹框，只放本会话的数据：标题下是 Harness 与模型；顶部「已用 / 窗口 tokens」和百分比，下面的进度条在自动压缩阈值处有一道虚线刻度；然后是「距自动压缩还剩 N tokens」（Harness 关了自动压缩时为「自动压缩已关闭」）、「上下文构成（估算）」（仅 Claude：按 Claude 给的顺序列出占窗口的分类及其 tokens 和占比，延迟加载的工具定义合成一行灰字；剩余空间和压缩缓冲不单列）、「本会话累计」（输入、输出、缓存读、缓存写，有缓存时加缓存命中率，费用大于 0 时加「估算费用（按标价）」；Claude 含子 Agent），最后是统计口径的脚注。主机没报告的数据整行不显示，不写「未知」；一项都没有时只显示「发送消息并收到回复后显示用量。」。用户消息显示发送时间（如「11月25日 14:51」）；排队的引导与排队消息在待发送列表里（见上）。
- 通知卡片（polyforge#384）：后台任务、后台子 Agent 结束和上下文压缩在会话记录里是一行卡片，样式和工具卡片一致：图标、标题、状态（已完成 / 失败（退出码 N） / 已停止，颜色同工具卡片）、耗时（「8 分 36 秒」）和展开箭头。标题优先用发起它的那次调用的描述（Bash 的 description），没有就用命令开头或子 Agent 的名称。发起它的卡片按任务 id 在本页的工具结果里找；找到了，行尾有「定位」，点了展开所在折叠并定位到那张卡片。卡片默认收起，展开后显示完整命令（等宽，可复制）、输出或记录位置，以及子 Agent 的错误和结果。各种通知原文的解析规则都在 `renderer/notice-card.ts`；解析不出来的原文，标题取第一行（单行省略），展开后显示全文。通知行仍按 #328 的规则跟着本轮折叠。
- 一轮的折叠（`session-turns.ts`、`SessionTools.tsx`）：一轮结束后，最后一条有正文的回复是这一轮的回答（同 pi-web `findFinalAssistantIndex`），显示在折叠条下面，不计数；这一轮停在工具调用上时也一样，回答之后的工具调用显示在回答下面、不收进折叠（唤醒过多次的一轮只在最后一段里找回答，最后一段没有回复时照旧展开最后一段；本页当场停止的一轮照旧展开，刷新后页面不知道停止过，按停在工具调用上显示）；折叠条只数回答之前的过程：中间的回复记「N 条消息」，工具调用记「N 次工具调用」，只有工具调用时只写后者；没有过程时不显示折叠条。和 pi-web 的差别：pi-web 每条消息算一条（工具调用消息也算），本页只数回复。页面没读到的更早一轮的后台子 Agent（或这个页面从没见过它开始的）又报来进度时，它的卡片不挂到当前这一轮末尾，只在运行条里列出——以前这样挂上去的卡片标题只有「Agent」，还会让当前这一轮的回复被折进「1 条消息 · N 次工具调用」。后台子 Agent 在本轮之后才结束的：主机把它的结束补记在卡片上；更早保存为「运行中」的卡片，按历史里它结束时的通知（「Background agent `<id>` completed …」）显示已完成 / 失败 / 已停止，不再写「结果未知」。
- 本轮状态行（polyforge#383）：从按下发送到回复开始，会话末尾一直有一行状态。消息下方先显示「正在发送…」；主机收下后，状态行出现在这条消息下面：「已送达，等待模型… N 秒」，从主机收下时开始计时，模型的第一个事件（思考、写工具参数、正文、工具调用、权限询问）一到就改成对应状态；等了 20 秒仍没有动静时改为「模型响应较慢，仍在等待…」，不判失败。之后正文还没开始时显示「正在处理」。以前主机收下消息后、Harness 回显之前（运行时冷启动的那几秒），消息下面空着，「正在处理」却出现在这条消息上方。还在待发送列表里的消息（排队的引导、排队消息、等连接恢复的消息）不显示「等待模型」。
- 思考过程（polyforge#369）：回复正文上方是可折叠的「思考过程」，内容是模型的思考摘要（Pi 本来就会请求，Claude 由主机在会话开始时请求）。默认折叠成一行（同 pi-web 的默认）：模型还在思考时这一行是思考摘要的第一行、跟着流式更新并脉动，点开可看全文；结束后是「思考过程 · 已思考 N 秒」（Claude 报告了思考用时才写秒数），点开或收起后会一直保持到这一行重新挂载为止。思考后直接调用工具、没有正文的回复，是只有「思考过程」的一行：它跟其他过程一起收进本轮折叠，不计入「N 条消息」，也不会被当作本轮回答。思考摘要存进主机历史（每块最多 64 KB），刷新后还在。手机上相同。设置 › 界面 › 使用偏好 ›「显示思考过程」默认开；关掉后不显示任何思考摘要（只有思考的那种行整行不显示），模型思考时只显示原来的「思考中 N 秒」；这个开关只影响显示，主机照样请求摘要。
- 回复流式输出期间，这一轮的头部（「pi/glm-5.3」那一行）在模型名旁显示估算的输出 Token 数（「↓ 120」）和速率徽标（「45.2 t/s」），照搬 Pi Web（`../../packages/ui/src/session/stream-token-rate.ts`）：按回复文本估算，CJK 字符 1 个算 1 个 Token，其余每 4 个字符算 1 个，文本只追加时只算新增部分；速率从该回复第一次计到 Token 时起算，满 0.5 秒才显示，每 300 ms 更新，四档颜色取主题色（≥50 用强调色填满徽标，≥30 绿、≥15 琥珀、其余红为浅底色字；雾青的强调色是青绿，填满才与绿档分得开），徽标提示写明档位与区间；回复结束后两者消失，提示写明是估算。起算点按回复的时间戳与模型记在页面里（最近 32 条），所以切到别的会话再切回时，主机在新 watch 开始时把这条回复至今的文本连同它最初的时间戳、provider 与 model 重放一次（[主机服务说明](../station/service.md)），流式行显示整段至今文本（含切走期间流出的），Token 数含已流出的部分，速率接着最初的起算点算；已结束的回复不重放（历史里已有）。没有时间戳的回复（或页面重载后加入的）同样只计加入后的部分。Claude 与 Pi 相同；思考与工具参数不在事件流里，不计入。
- 流式输出时会话记录跟住末尾（`SessionView.tsx`）：由会话记录内容的尺寸观察者在浏览器排版之后滚到底，不在每段文字渲染后读 `scrollHeight`（那会让整份记录每段多排版一次；500 条消息的会话里每段约 1 次强制排版，现在为 0）；往上翻看时不跟，只亮「回到最新消息」上的新内容标记。只跟流式回复本身的增长：图表晚一步画出、展开卡片、图表切到「源代码」这类内容自己变高变矮时不滚动，刚点的按钮留在原处。
- 附件和记忆引用随草稿按会话保存：附件（每条最多 8 个、合计 20 MB）显示在输入框内，非图片文件先上传到 `.polyforge-attachments/`，发送时在正文后附 `@路径`；记忆页「引用到当前会话」把记忆作为可移除的引用附上，发送时以 `［引用记忆］标题` 块拼在消息末尾。
- 输入框续写 Markdown 列表（owner 2026-12-04，`../../packages/ui/src/kit/markdown-list-continuation.ts`，移植自 Pi Web）：会话输入框、团队消息的回复框、子 Agent 的「插话」和建工单的「目标」里，在列表项上换行（桌面 Shift+Enter；「发送快捷键」为 Ctrl/⌘+Enter 时的 Enter；手机上的回车；团队消息与「目标」里的 Enter）自动接上下一项：有序 `1.`／`1)`（编号加一，补零位数不变）、无序 `-`／`*`／`+`、任务 `- [ ]`（新项不勾选）、中文「1、」（最多 3 位数字，「2020、」不算），保留缩进；在空项上换行则清掉标记、结束列表。分隔线（`---`）和代码块里不续写，有选中文字时照常换行，输入法组字中不触发；续写是一次普通编辑，`Ctrl/⌘+Z` 一次即撤销。文件编辑器、工作流文件、扩展的编辑框和设置里的文本框照常换行。
- 手机上回车总是换行（owner 2026-12-05，`mobile-shell.ts` 的 `onPhone`：安卓和 iPhone App 里不论宽度，浏览器里是触屏且宽度不超过 700px，即样式表里手机布局的条件）：会话输入框、子 Agent「插话」都只用发送按钮发送，Ctrl/⌘+Enter、Alt+Enter 也不发送；发送、引导、排队按钮的提示不写快捷键。设置 → 界面 → 使用偏好的「发送快捷键」只管桌面，下方注明「手机上回车总是换行，用发送按钮发送。」。
- 会话里的图片点击放大（owner 2026-12-04，`../../packages/ui/src/kit/ImageZoom.tsx`，交互仿 Pi Web 的 `ImagePreview`）：输入框里待发送的图片附件、回复 Markdown 里的图片、文件视图里的图片都是可 Tab 聚焦的按钮，点击或回车打开全窗口查看层（深色遮罩，整张图适应窗口、保持比例，小图不放大）。滚轮（含触控板双指缩放）以指针为中心缩放，手机上双指捏合缩放；双击（手机上双击）在「适应窗口」和放大（适应的两倍，大图则为原尺寸）之间切换；放大后用鼠标或单指拖动平移，图片边缘不会拖进画框，始终看得见。Esc、右上角 ×、点击图片以外的空白处都会关闭，焦点回到原图；手机 App 的返回键同样先关闭它。「打开原图」在新窗口（浏览器里是新标签）打开图片本身，「下载」按附件名保存（无名时为「图片.<扩展名>」，缺扩展名时按类型补上）。安卓和 iPhone App 没有新窗口，不显示「打开原图」；App 的桥有 `saveFile`（dev.30）时「下载」改叫「保存」，交给 App 保存（安卓存进「下载」，iPhone 弹分享面板），没有 `saveFile` 的旧版 App 不显示这个按钮。回复里的图片只显示两种来源：`data:` 图片（PNG/JPEG/GIF/WebP），以及会话目录里按相对路径引用的图片（经主机 `file-download` 路由读取）；网络地址、绝对路径、含 `..` 的路径和读不到的图片仍显示为「[图片：说明]」（页面 CSP 只允许本源和 `data:` 图片）。已发送消息里的图片和工具结果里的图片（owner 2026-12-04，`../../packages/ui/src/session/HistoryImages.tsx`）：主机把图片随历史存下（主机服务说明的 History images 一节），历史里显示缩略图（最宽 240px、最高 160px，保持比例；消息的在消息下方靠右，工具结果的在工具卡片的结果下方），点击同样用这个查看层放大，「下载」保存为「图片-<sha256 前 8 位>.<扩展名>」；图片读自本会话的 `GET /api/sessions/<id>/images/<sha256>.<扩展名>`。超过单张 5 MiB 或本会话图片已满 100 MiB 时主机不存，历史里该处写「图片未保存：超过单张 5 MiB」或「图片未保存：本会话的图片已满 100 MiB」；读不到的（例如文件已不在）显示「[图片]」。本改动之前写下的历史只有占位，照旧显示「[图片]」，不回填。
- 图块和 SVG 文件点击放大（owner 2026-12-05，`../../packages/ui/src/kit/MarkdownDiagram.tsx` 的 `PictureView`）：会话、记忆和 Markdown 文件里的 ```svg / ```mermaid 图，以及文件视图里的 .svg 文件，图本身就是可 Tab 聚焦的按钮，点击或回车用上面同一个查看层打开，缩放、平移、双击、双指捏合和各种关闭方式都相同。查看层里挂的是同一份消毒后的 SVG（`svg-sanitize.ts`，不另走一遍、也不转成位图），每次缩放按新尺寸重画，任何倍数都清晰；整张图适应窗口，比窗口小的图也放大到适应（矢量图不受「小图不放大」限制），底色是图卡片的底色，随主题变。查看层没有「打开原图」「下载」，保存仍用图卡片标题栏的「SVG」。
- 会话回复里的文件路径点开在右侧栏「文件」中（owner 2026-12-04，`../../packages/ui/src/kit/file-link.ts`、`FileLinks.tsx`，仿 Pi Web `MarkdownBody` 的本地文件链接）：href 是相对路径、绝对路径或本机 `file:` 地址的 Markdown 链接，以及读起来像路径的行内代码（带 `/` 且最后一段像文件名，或单独一个常见源码／文档扩展名的文件名、`Makefile`、`.gitignore` 这类名字；含空格、`:`（行号除外）、`~`、`@`、通配或 shell 字符的不算），显示为链接样式的按钮，可访问名称为「在文件浏览器中打开 X」（带行号时加「第 N 行」），文字仍可随回复一起选中，指针为手形。路径可带 `:行`、`:行:列`、`:行-行` 或 `#L行`。正文纯文本不识别路径，工具卡片里的路径不可点（Pi Web 也不可点）；网页链接照旧在新标签打开。网页链接若指向仓库里的源码文件（代码托管站 `blob/<ref>/` 之后的路径，如 GitHub、GitLab 的 `-/blob/`、Bitbucket 的 `src/<ref>/`、raw.githubusercontent.com；其他网站取整个 URL 路径；末段须有源码或文档扩展名，网页、目录、压缩包不算），链接后多一个小文件图标「在文件浏览器中打开 X」（带 `#L行` 时加行号）：点链接仍打开网页，点图标把该路径当相对路径在工作空间里找（同下），打开本地那份。渲染时不请求主机，点击时才查找（dev.30 FILELINK2 起找遍本主机已登记的工作空间）：绝对路径在会话目录内就在会话目录打开，否则由主机的 `workspace-search` 认出它所在的已登记工作空间并在那里打开，不在任何已登记工作空间里就说明「X 不在本主机的工作空间里，文件栏只打开工作空间里的文件。」、不打开；相对路径先按会话目录、再按工作空间根找（落在会话目录外时在本工作空间打开），都没有时用主机的 `file-search` 按路径后缀在会话目录里查，再用 `workspace-search` 在本主机其他已登记工作空间里查（含 `.repo`；见主机服务说明 Session files 一节）：唯一一个直接打开，多个时在输入框上方列出供选择（另一个工作空间里的带工作空间名；第一项获得焦点，Esc 取消），都没有时说明「本主机的工作空间里都找不到 X」。在另一个工作空间里打开时，文件栏切到那个工作空间的目录（按它的 place id 读），顶部标明「来自工作空间 <名>」并给「回到会话目录」；那里的「插入草稿」写文件的绝对路径。打开、定位和高亮行号由「在文件浏览器里打开」完成（见「右侧栏」）。Android／iPhone 应用里同样打开文件栏（dev.30 M-NAV），返回键关闭文件栏回到回复。
- 端口（polyforge#286 dev.31 PREVIEW，rc.1 前叫「预览」；网页标签、会话归属、连不上页 polyforge#308 PORTS；`packages/ui/src/files/PreviewDialog.tsx`、`WebTab.tsx`、`preview-link.ts`；主机侧见[主机服务说明](../station/service.md)的「预览」段）：主机里起的开发服务器经主机的 `/preview/<端口>/` 打开，浏览器、手机和 Mac 应用各走自己连主机的那条路（HTTPS 前端、对外访问的 ts.net 名、Mac 本机），先要登录主机。侧栏底部与「设置」并排的「端口」（polyforge#313；dev.31 是「AIHub」下的「预览」；桌面上只有图标，见「侧栏的品牌图标、底部一行与折叠」）列出主机里正在监听、可以预览的端口（1024 以上；主机自身的服务端口、别的用户的进程不列）：端口、命令摘要、目录和「哪个会话起的」（会话标题；终端起的写「终端」；工单步骤起的写「工单 <编号>」；认不出时不写）。桌面上按钮写「端口 N」（N 是在监听的端口数，页面显示时每 30 秒重读），点开在按钮上方弹出小框（打开期间每 5 秒重读，ⓘ 里是 base 的用法）：桌面（浏览器和 Mac 应用）里点一行在当前窗格开一个「网页」标签，行尾「新窗口」在新标签页（Mac 应用里是应用的预览窗口）打开、「复制」复制地址，地址都是主机的预览来源（见下）；主机没有给出预览来源时点一行在新页面打开。手机（抽屉底部的「端口」图标，带同样的端口数徽标）仍是「端口」对话框，点一行在新页面打开。
  - 网页标签（桌面，主机给出预览来源时；`web-tab-context.ts`，polyforge#333）：预览来源是主机的同一个名字换一个端口（Linux 安装器的 `--preview-port`，默认 443 旁的 8443 或主机端口＋1；Mac 本机是 `127.0.0.1:30144`；对外访问的 ts.net 名是 `:8443`），由 `GET /api/preview/ports` 的 `origin` 告诉页面。标签的 iframe 载入预览来源上的外壳页 `/frame/?to=/preview/<端口><路径>`，外壳页再把开发页放进自己的框架里，所以开发页与主机页不同源：开发页脚本碰不到主机页面的窗口（Mac 应用的应用桥在上面，访问 `parent`、`top` 得到 undefined 或被浏览器拦截），也不能用主人的登录调主机的 API（预览来源上没有 `/api`，主机的 `/api` 拒绝别的源）；主机的 `/preview/` 不再给任何页面嵌。主机页读不到别的源的 iframe，地址、标题、后退前进和主机出错页都由外壳页用 postMessage 转述，页面只当显示用、不照做，路径只认本端口的。一行工具条（后退、前进、刷新、地址、在新窗口打开）在 iframe 上方。地址栏和回复链接里的地址先解析 `..`（含 `%2e%2e`），解析后不在该端口的 `/preview/<端口>/` 下（别的端口、主机的 API）就标红、不打开；iframe 沙箱不给顶层导航。切到同窗格的别的标签时网页保持加载，切回来不重载；窗格布局随界面状态存在主机上，刷新页面后标签还在（存成 `web:<端口><路径>`）。标签先查端口列表，列表里没有的端口再问主机本身；主机的出错页（也包括外壳页报来的）换成页面自己的空状态，跟随所选主题：没人监听（404）或连不上（502）列出常见原因、带「重试」、每 5 秒自动再查，服务起来后回到用户最后所在的页面；端口被拒（403）或登录过期（401）只写主机给的原因，不列常见原因、不自动重试。外壳页 8 秒内没有报到（经 SSH 隧道或外层代理只转了主机端口、防火墙没放行预览端口），标签写「预览端口连不上」并给「重试」「在新窗口打开」。手机，以及没有预览来源的主机，恢复到桌面开的网页标签时不加载开发页，只给一个「打开网页」按钮。Mac 主窗口的子框架只放行预览来源（同协议、同主机名、不同端口）上的外壳页和预览页；开发页里的第三方 iframe 不加载，`target=_blank` 指向别的网站的链接不打开（请用「在新窗口打开」）。
  - 回复里的 `/preview/<端口>/…`（正文、行内代码、链接）和开发服务器打印的 `http://localhost:<端口>/preview/<端口>/…` 都是这样的链接，会话规则让 agent 这样给链接；没带 base 的 `http://localhost:<端口>/` 不转。桌面里单击开（或跳到）该端口的网页标签，⌘／Ctrl／Shift 点击在新标签页（Mac 应用里是应用的预览窗口）打开，链接指向预览来源；手机上在新页面打开（经主机自己的地址）。
  - Mac 应用的预览窗口（新窗口、⌘ 点击）：标题「端口」，共享该主机的登录，不带应用桥，只在该主机名的 `/preview/` 页面间跳转（主机来源的或预览来源的）。预览窗口里 `target=_blank` 指向别的网站的链接交给系统浏览器（每秒至多一次），页面自己跳到别的网站（脚本、OAuth 跳转）不放行；出错页上的「打开主机页面」把该主机的应用窗口提到前面（在那里重新登录）。安卓应用把新页面交给 Chrome 的自定义标签页，那里要先另外登录一次主机（遗留）。
  开发服务器必须以 `/preview/<端口>/` 为 base：路径原样转发、不剥前缀，主机把 Host 和 Origin 改成 `localhost:<端口>`，开发服务器自己的本机检查照常通过。

  | 工具 | base 设置 |
  | --- | --- |
  | Vite | `vite --base /preview/5173/`（或配置里 `base`），热更新走同一路径（已实测） |
  | Next.js | `next.config` 的 `basePath: '/preview/3000'`（未实测） |
  | webpack-dev-server | `output.publicPath` 与 `devServer.devMiddleware.publicPath` 设为 `/preview/8080/`（未实测） |
  | Astro / SvelteKit | `base: '/preview/4321'` / `kit.paths.base: '/preview/5173'`（未实测） |
  | 设不了 base 的静态服务（`python3 -m http.server` 等） | 直接起打不开；把目录链到 `/preview/<端口>/` 下再起：`mkdir -p /tmp/site/preview && ln -s "$PWD" /tmp/site/preview/8000 && python3 -m http.server 8000 -d /tmp/site`（已实测） |
- 打开会话（`SessionView.tsx`、`HistorySkeleton.tsx`、`history-cache.ts`）：读历史时先显示和会话版式一致的骨架（右边一条提问、左边几行回答和一张工具卡的占位，系统减少动态效果时不闪动）；超过 2 秒还没读完，骨架下写「仍在读取历史，已等待 N 秒；会话很长或网络较慢时会久一些。」。第一次读失败时，骨架换成「读取历史失败：<原因>」和「重试」，不会误显示成「开启一段新对话。」；没有收到主机任何回答（断线、超时）时原因由顶部连接条说，这里只写「连接恢复后会自动重新读取历史。」和「重试」。从空白打开时第一次只读最近 20 条，更早的在往上滚时按 50 条一页接着读，之后的刷新也是 50 条。会话状态（底栏的模型、权限所依据的运行状态）与历史同时读，底栏不等历史读完；但实时连接和待发送列表的发送仍等第一次历史读完（历史说明哪条已经发出过，再发不会重复）。页面在内存里记着最近显示过的 8 个会话：切回其中一个时先显示上次的内容，同时读一次历史对齐（没变的行不重绘）；刷新页面后清空。手机、桌面一样。
- 输入请求（权限审批、提问，`SessionDialog.tsx`）：卡片标题上方一行写明来源「会话「<会话名>」」，Claude 的子 Agent 发起的再接「 · 子 Agent「<名称>」」，名称与运行条里的一致（主机按请求的 `agent_id` 找到子 Agent，放在请求的 `agent` 字段）；分屏或手机上同时看几个会话时，能分清是谁在问。侧栏会话列表里的键盘焦点框画在控件内侧（列表区会裁掉画在外面的部分）。
- Pi 的更早历史在滚近顶部时按游标自动加载（Pi Web 的预取），也可点「加载更早记录」。Claude 在桌面只显示最近历史，更早记录暂不可见（界面写明「更早记录暂不可见」）。Pi 在收到首条消息前可能没有持久历史。真实模型验收需要已授权的主机、有效模型凭据及可信 HTTPS。

## 远程主机

Mac 应用可以同时保存本机和多台远程主机。整个应用只有一个窗口：启动页和每台主机各是窗口里的一个页面（`src/main/host-stage.ts`），同一时刻只显示一个，切换主机不再开新窗口，全屏里切换也留在同一个空间。唯一另开的窗口是图片查看层的「打开原图」：主进程只放行本主机页面自己生成的同源 `blob:` 地址，在独立的小窗口里显示图片，这个窗口不运行脚本，也不能再打开或跳转到别处。

- 页面侧（Mac 应用的 `polyforgeClient.workstations`；浏览器没有它，只显示当前主机）：
  - 顶栏主机菜单：本机在前（提示「这台设备」），远程主机显示地址，当前项打勾，离线的标「离线」，地址对不上的标「地址不符」；每行行尾一个「⋯」（「管理…」，polyforge#314）直接打开 设置 › 主机 › 此主机 里这台主机的页面（「返回此主机」回到当前主机），添加在菜单末尾的「添加远程主机」；打开菜单时重新探测各主机。选中另一台即在同一窗口里打开它（当前页面收起但保留）；第一次打开时新页面先在后台载入，载好才切过去，失败时原页面不动、用提示说明；主机拒绝已保存的密钥时打开 设置 › 主机 › 此主机 里这台主机的页面，焦点在密钥框。
  - 「添加远程主机」对话框（`settings/WorkstationDialog.tsx`）填名称、地址和密钥，连接一台已在运行的主机。粘贴带 `https://` 或 `http://` 的地址会自动选好协议；普通 HTTP 任意地址都可以，对话框提示「HTTP 会明文传输密钥，只适合内网或 VPN。」。「测试」先登录不保存；「添加并打开」登录成功才保存并打开，失败什么都不存，原因显示在对应的字段下。安装原生主机走启动页的「安装远程 Linux 原生主机」（上文「远程 Linux 原生首装」）。
  - 设置 › 主机 › 此主机（owner Q3，dev.30）：标题带连接状态徽标；「连接」节（远程主机为本设备上的名称、地址与密钥；行名只写「名称」「地址」，添加主机对话框和启动器里仍是「主机名称」「主机地址」）、「版本」节（Bundle 版本、「前往 Harness」——Harness 安装状态只在 Harness 页，S4；节标题右「刷新」重读主机设置）、「运行容量」、网络、浏览器的「登录」节（「退出此浏览器」）。其他保存的主机（只在有主机桥的 Mac 应用里）没有自己的设置页（polyforge#314 起去掉了「这台 Mac 保存的主机」页）：从顶栏主机菜单那一行的「管理…」进入，在「此主机」的位置显示它的页面，页顶「返回此主机」回到当前主机；标题右「打开主机」，页末「危险操作」里「从这台 Mac 移除」（二次确认，只删这台 Mac 上的地址和密钥，失败原因留在确认框里）。远程主机的名称、地址与密钥在页面上原地修改，没有编辑对话框：点值即可编辑，Enter 保存，Esc 或 × 撤销，焦点离开即取消；地址与密钥一起保存，密钥框显示「已配置」，留空沿用已保存的密钥。主进程先用新地址或密钥登录成功才保存，保存不打开主机；当前主机在同一地址换了密钥后重新登录，换了地址则由应用在新地址重新打开。
  - 此主机的「运行容量」（polyforge#353，`settings/SettingsCapacity.tsx`；Mac 应用里在「资源与安装」页签）：先列「默认值依据」（本机的核数与内存，即主机自己看到的份额），再原地编辑四项主机设置——「同时运行的工单」（`max_jobs`）、「同时运行的任务」（`max_tasks`）、「同时运行的重任务」（`heavy_slots`）、「重任务负载闸门」（`heavy_load_threshold`）。未设置的项留空，占位写「默认 N」，说明里写「留空用默认值 N」；清空后 Enter 即删掉这一项，回到按资源计算的默认值。前三项须为正整数，闸门须为正数。任务上限默认 2，其他默认值按主机进程的 CPU 与内存现算；写入走 `POST /api/settings/config` 的 `host-capacity`（带预期值校验，值已变化时回 409「运行容量已变化，请刷新后重试。」），运行中的主机即时生效。
- 存储（主进程，`userData` 下）：
  - 列表 `remote-workstations.json`（0600，schema 1）记录 id、名称、origin 和可选的代理方式（直连），不含密钥；损坏时另存为 `remote-workstations.json.invalid-<时间>`，以空列表启动。
  - 密钥 `remote-workstation-keys/<id>`（目录 0700、文件 0600，1 字节格式号 0 加 UTF-8 密钥）；读取时检查不跟随符号链接、普通文件、属主和单一硬链接。不用钥匙串，也不用 safeStorage。孤儿密钥要等列表读取成功后才清理。
  - 上次所在的主机记在 `last-workstation`。
- 登录：主进程在每个 origin 专用的纯内存分区里用 Electron net 先 GET、再 POST `/api/web-auth`（带 Origin，只走系统信任链），确认 `pi_web_session` 已写入后才显示页面。证书验证不过时提示「无法验证 <主机> 的 HTTPS 证书。」。保存的 `http://` 地址收到 TLS 前端对明文请求的回答（400「Client sent an HTTP request to an HTTPS server.」，安装器已把它改成 HTTPS）时，提示「已改用 HTTPS」并指向「直接连接」（`fail.movedToHttps`）。登录 12 小时过期后，页面自动调用 `signInAgain()`，主进程用保存的密钥重新登录并刷新页面；仍被拒绝时页面打开 设置 › 主机 › 此主机，焦点在当前主机的密钥框。
- 窗口与启动：切到其他主机时原页面只收起，草稿、终端都在；收起的页面全部保留，不自动关闭。收起的页面出错时只关闭这一页。有上次的主机时直接进入它，打不开才在同一窗口显示启动页列表和原因。菜单「设置…」（⌘,，dev.30 S5；macOS 在应用菜单，其他平台在「主机」菜单首项）让当前显示的主机页面打开设置（页面经 `polyforgeClient.onSettingsRequest` 声明支持；启动页在前或旧页面时显示启动页列表）。菜单「主机 › 切换主机」在同一窗口显示启动页列表：要换到别的主机就用它。关闭窗口（红灯、⌘W）与 ⌘Q 是同一个「退出应用」（`src/main/app-quit.ts`）：远程主机只断开连接，应用随即退出。本机主机停止时窗口换成启动页的退出框（已等待的秒数、进度条）；超过 30 s（`QUIT_PATIENCE_MS`）或停止失败时给「强制退出」（`app.exit(0)`），经启动页自己的桥 `polyforgeLauncher.forceQuit`（主进程 IPC `launcher:force-quit`，只认启动页主框架，且只在框里给出按钮时才生效；主机页面和步骤 agent 都够不到）。
- 移除远程主机只删除这台 Mac 上的列表项、密钥、SSH 目标、页面和分区数据，不连服务器，服务器上的主机和数据都不受影响，主机离线时照样能移除。两个入口：
  - 「管理…」打开的其他主机的页面：「危险操作」里「从这台 Mac 移除」+ 二次确认（`workstations.remove`；当前显示的主机会被拒绝）。
- 风险（各一行）：普通 HTTP 会明文传输密钥和 Cookie，只适合内网或 VPN；远程密钥以 0600 明文文件放在 `userData`，Time Machine 备份里也有；每个主机页面都拿得到这套桥，被篡改的远程 Bundle 可以列出其他主机的名称和地址、触发打开或添加，但读不到密钥；收起的主机页面一直占用内存并保持事件流；安装命令里的密钥会留在远程机器的 shell 历史里。

### 经 SSH 登录（Mac 应用）

页面经 `polyforgeClient.remoteInstall`（类型和通道在 `src/shared/client-app-bridge.ts`）让主进程登录 Linux 服务器：原生主机的首装与操作（`remote-install-native.ts`）和共享 AIHub 的「设置 SSH 登录…」与升级都用它。页面只送结构化的值，主进程用 `src/shared/workstation-install.ts` 的同一套规则再查一遍。

- SSH 库是 ssh2，只用纯 JavaScript：主进程第一次用到时才加载（单独的分块）；它的两个可选原生模块（`cpu-features`、`sshcrypto.node`）都在 try/catch 里，打包后找不到就回到 Node 自带的加密，安装包里没有 `.node` 文件（`test:desktop` 检查）。
- 应用密钥：`userData/ssh/`（0700）下的 `id_ed25519`（OpenSSH 格式、无口令，由应用用 Node 的加密生成）和 `id_ed25519.pub`，都是 0600，所有服务器共用一把。读不出时另存为 `id_ed25519.invalid-<时间>` 并重新生成，页面提示要重新加到服务器。两种登录方式：把公钥手动加进服务器（页面给出一行追加命令）；或者用密码登录一次（密码不保存、不记日志），主进程随即幂等地把公钥追加进 `/root/.ssh/authorized_keys`（目录 700、文件 600，有 `restorecon` 时恢复 SELinux 标签），再用公钥重新登录确认。
- 服务器指纹：只用应用自己的 `userData/ssh/known_hosts`（OpenSSH 格式，0600，端口不是 22 时写成 `[主机]:端口`），不读不写 `~/.ssh/known_hosts`。没见过的服务器先返回 `host-unknown` 和指纹，用户确认后带上指纹重连，密钥交换通过后立刻记住。指纹变了返回 `host-changed`，带新旧两个指纹，用户勾选核对后带 `replace` 才替换。已记住的服务器优先协商同一种主机密钥算法。
- 每次请求都用应用公钥重新登录，用完就断；会话只记服务器地址和指纹，绑定发起的页面。关闭对话框时还在进行的登录或请求被放弃：`close(会话)` 断开会话上正在跑的请求的 SSH 连接，`close(attempt)` 断开还没登录完的连接，都以 `cancelled` 结束。

- 风险（一行）：Mac 上保存的是能以 root 登录服务器的私钥（0600 明文，Time Machine 备份里也有），每个主机页面都能借它在信任它的服务器上触发安装或改资源上限，但拿不到私钥和主机密钥，也不能执行任意命令。

## 手机范围

手机（polyforge#318，`mobile-shell.ts` 的 `onPhone`／`usePhone`：手机 App 任意宽度，或 700px 以内的触屏浏览器）保留主要功能，其余是电脑或平板的事，手机上不出现入口（不是灰掉）。平板上的浏览器与电脑相同；安卓 App 装在平板上仍按手机处理（任意宽度），所以提示语「请在电脑或平板上操作。」说的平板是平板上的浏览器。手机 App 宽于 760px（横屏、平板）时左栏常驻，主机存的分屏只显示选中的窗格。

| 入口 | 手机上 |
|---|---|
| 会话、运行态、团队消息、终端、记忆、工单页、建工单、任务、端口、调试 | 保留 |
| 会话标签栏 | 保留（polyforge#366，owner 12-07 推翻 #318 的「没有标签栏」）：每打开一个会话多一个标签，点标签切换，「×」关闭，「＋」新建；标签最宽 140 px，状态位在标题前；只有一个窗格：没有窗格切换、分屏和「关闭窗格」，主机存的分屏在手机上只显示选中的窗格及其标签；顶栏不写会话名 |
| 消息时间 | 离上一个显示出来的时间不到 10 分钟的不写，点按消息时随操作一起出现 |
| 顶栏 | 运行态、团队消息、文件、终端和主题按钮（各 36 px 宽、紧挨着；主题按钮与桌面同一个下拉框，选择和设置 › 外观同一份，polyforge#409）；主机按钮是图标、状态点（绿：已连接；琥珀：正在重连；红：离线或被拒，读屏读出状态）、主机短名（tailnet 后缀 `.tailXXXX.ts.net` 不显示，太长截断加省略号；370 px 以内隐藏图标，名字不隐藏）和展开箭头，不会挤掉右边的工具 |
| 抽屉里的工作空间管理 | 没有：工作空间「⋯」、「添加工作空间」、「添加为工作空间」都只在电脑上；数据页没有工作空间时写「请在电脑或平板上添加工作空间。」 |
| 文件 | 只读：没有编辑器，「下载」「插入到草稿」「复制路径」保留 |
| 运行详情 | 点票卡后整屏盖住运行态栏（顶栏仍在）；「步骤设置」只读，不能改模型、不能加回退、不能开关跳过 |
| 工单、工作流的详情 | 单栏展示，返回列表；工作流只读，可查看步骤图、说明和最新分析 |
| AIHub | 只有运行态势和我的工单，固定只看我的（见「AIHub」） |
| 设置 › 界面 | 外观（没有会话宽度、窗格最小宽度）、终端；没有使用偏好 |
| 设置 › 主机 | 此主机、健康检查（没有去往仅电脑页的按钮）、Git 与 GitHub（只有默认身份和 GitHub 账号）、对外访问（没有添加手机）、调试 |
| 设置 › Harness | 保留；子代理类型只读 |
| 设置 › Harness › Pi / Claude Code › 环境变量 | 只在桌面编辑。手机上只显示一句「环境变量请在电脑上编辑。」，不读取、也不显示变量（owner 12-06 ⑥，polyforge#326；`HarnessEnv.tsx`；`mobile-settings.spec.ts` 的「环境变量」一例） |
| 设置 › Harness › Pi / Claude Code › AGENTS.md | 只在桌面编辑。手机上只显示一句「AGENTS.md 请在电脑上编辑。」，不读取也不写（polyforge#334；`HarnessInstructions.tsx`；`mobile-settings.spec.ts` 的「AGENTS.md」一例） |
| 设置 › AIHub | 连接（没有「添加 AIHub」）；没有项目、用户 |
| 设置 › 工作空间 | 没有 |

设置打开到手机不列的页（比如别处的链接带了这个页）时，头部是页名，内容只有一行「请在电脑或平板上操作。」，返回回到设置列表。每页的第一条内容在三档手机宽度（360、390、412，按各自真实屏高）下都在屏高 35% 以内，上方最多两行控件（`test/mobile-first-screen.spec.ts`）；范围本身由 `test/mobile-scope.spec.ts` 检查。

## 右侧栏

顶栏右侧的图标切换四个大类（运行态、团队消息、文件、终端；桌面还有第五个「调试」，见「调试面板」），再点一次收起。每个大类（调试除外，它只有标题行）有自己的一排标签，就是右侧栏的 header；它和左侧会话标签栏同高，都用 `--shell-tabs-height`（32px，触屏 42px）。标签排可横向滚动，竖向滚轮也会转成横向；当前标签会自动滚进可见区。键盘操作与左侧标签相同：←/→/Home/End 切换，Delete 关闭可关闭的标签。header 右端是本类的按钮（如刷新）和「收起」。通用组件是 `SidePanelTabs.tsx`。

右侧栏左边缘可拖动（或聚焦后用 ←/→/Home/End）调整宽度（`sidebar-width.ts`，owner 2026-12-04）：最窄 280px；最宽是视口宽度的 60%，同时中间会话区至少留 340px（视口 − 左栏 − 5px 拖动条 − 340px），两者取小。没拖动过时的默认宽度（owner 2026-12-04，所有大类共用）要能放下文件栏的两栏：视口的 36%，至少 560px（两栏阈值 520px 再留 40px），不超过上面的最宽值——1280、1440 为 560px，1920 为 691px，2560 为 922px；窗口窄到最宽值不足 520px 时（约 1049px 以下，如 1024 为 495px）就按最宽值打开，文件栏为单栏。拖动过的宽度保存在 client-state 的 `rightSidebarWidth`，优先于默认值；超出当前窗口的上限时按上限显示。窗口不超过 1000px 时右侧栏浮在会话上方，宽度固定（最宽 460px，手机为全宽），不能拖动。

- 运行态：header 只有一个「运行态」标签（带票卡数）、「刷新运行态」和「关闭运行态」；内容见「运行态」一节。
- 文件：像 IDE 一样左边是文件树、右边是打开的文件（`FileExplorer.tsx`，布局规则在 `file-ide-layout.ts`）。
  - 两栏：文件栏本身至少 520px 宽（文件树最窄 160px + 文件最窄 360px：文件视图工具条的按钮约 210px，另留约 40 列代码），且窗口宽于 700px 时，左栏是文件树，有自己的标题行（会话目录名，提示里是完整路径）和「隐藏文件树」；右栏是文件标签条和文件视图，标签条右端是「刷新文件」「收起」，文件树隐藏时这里多一个「显示文件树」。两栏之间的分隔可拖动（或聚焦后 ←/→ 每次 16px、Home/End 到最窄/最宽）：文件树默认占文件栏的 30%（160–280px），最宽到文件只剩 360px。文件树宽度和是否隐藏存在 client-state 的 `fileTreeWidth`、`fileTreeHidden`（各会话共用）。当前文件在树中高亮（`aria-current`）。没有打开文件时右栏提示「在左侧文件树中选择文件。」。
  - 单栏：文件栏窄于 520px（拖窄了、窗口约 1049px 以下、窗口不超过 1000px 时的浮层）或手机宽度（≤700px）时保持原样：最左是固定的文件树标签，显示会话目录名，提示里是完整路径；后面是打开的文件。宽窄变化时（拖动右侧栏、改变窗口）两种布局自动切换，打开的标签、展开的目录与高亮都不变；单栏时选中的是文件树标签、切到两栏时右栏显示最近看过的文件。
  - 在文件浏览器里打开（`open-in-files.ts`，接口冻结在 lanes/D29/FILEIDE/interface.md）：页面任意处可经 `useOpenInFiles()` 调用 `openInFiles({ sessionId, path, line?, column? })`。路径相对会话目录，或是会话目录内的绝对路径。先向主机确认（读 `file-download` 的 1 个字节判断文件，404 时再列目录判断目录），确认前界面不变；失败只返回原因和可显示的中文说明（不在窗格中的会话、会话目录之外、无法识别的路径、找不到、无权读取、主机暂时无法读取），由调用方决定是否提示。成功时选中显示该会话的窗格，打开「文件」，展开到它的各级目录并把树滚到该行，打开或切到它的标签；给了行号时滚到该行并高亮（代码行号加粗，Markdown／JSON／SVG 切到「源码」，纯文本整行底色），行号超出时在文件顶部说明。目录只展开并定位，不开标签。Android／iPhone 应用里相同。
  - 文件树（两种布局相同）：行高 24px（紧凑列表 22px），行间无间隙。每级缩进 14px，每级有一条参考线。图标按类型分为文件夹、文件、Markdown、代码、JSON、图片、配置，都是单色线框。树从会话目录的内容开始，会话目录本身始终展开。header 的「刷新文件」重读已展开的目录和当前打开的文件（读到前保留原内容）；面板收起再打开不会自动重读。目录读不到时用中文说明（目录不存在、无权读取、主机暂时无法读取），与文件视图一致。
  - 行的操作（polyforge#390，`FileExplorer.tsx`、`file-entry.ts`，主机侧是 `POST`/`PATCH`/`DELETE /api/sessions/<id>/file-entry`，见[主机服务说明](../station/service.md)的「Session files」）：在行上右键（Mac 触控板双指点按），或点行末的「⋯」，会弹出同一份菜单：新建文件、新建文件夹、重命名、删除、复制路径、在终端打开。在树下方的空白处右键，菜单对会话目录本身，只有新建、复制路径和在终端打开。「⋯」平时隐藏，指针移上、行内有键盘焦点或菜单打开时出现；触屏和手机上一直显示，因为那里没有右键。菜单在打开的位置弹出，↑↓、Home、End 在各项间移动，Esc 或 Tab 关闭后焦点回到原处，焦点离开时菜单也关闭。新建的东西放在所选文件夹里（选的是文件就放在它旁边），名字在行内输入；重命名也在行内编辑，只改名字，不移到别的文件夹。回车保存，Esc 或离开取消；名字已被占用时，主机拒绝并提示「已有同名的文件或文件夹：<名>」，输入框留着、不覆盖。有未保存改动的文件或文件夹不能重命名，界面会说明原因。删除前先确认，写明路径；文件夹另写「会删除文件夹里的全部内容」。删除后无法恢复，不进回收站；已打开的标签随之关闭，重命名后标签和展开状态跟着改。「复制路径」复制绝对路径。「在终端打开」打开终端栏，在该文件夹（选文件时是它所在的文件夹）新建一个终端；文件栏显示的是别的工作空间的文件夹时这一项不可用，因为终端只能开在会话目录里。悬停、行内有焦点或菜单打开时整行高亮，规则同侧栏行（`--nav-hover`，「下载」「⋯」在其上再叠 `--nav-hover-layer`）；当前打开的文件仍是 `--nav-active` 加左侧蓝边。
  - 文件标签：点文件会打开它的标签并切过去；已经打开的文件只切换。同名文件在标签上补上一级目录（`README.md · docs`）。标签可用 ×、鼠标中键或 Delete 关闭。每个会话最多 10 个文件标签，打开第 11 个时，自动关闭最久没看的那个（当前标签和有未保存改动的标签都不会被关；10 个都有未保存改动时不打开新文件，用提示说明），并用读屏提示告知。每个会话的已打开文件和当前标签存在 client-state 的 `fileTabs` 里，刷新后恢复；内容在标签显示时重新读取。换会话就换成那个会话的标签。
  - 下载：文件行末尾有下载按钮（桌面在指针移上或键盘聚焦时出现，触屏和窄屏一直显示，窄屏 36×36），打开的文件工具条上有「下载」，任何大小、任何类型的文件都能下载，目录没有这个按钮。`file-download.ts` 先带登录续期读 1 个字节（`Range: bytes=0-0`），主机拒绝就在面板底部用中文说明（文件不存在或已被移走、无权读取、文件正在被改动、主机暂时无法读取、无法连接主机），可关闭；通过后用隐藏的链接交给浏览器下载，进度、暂停和断点续传（按字节范围）都是浏览器的，手机浏览器和主屏幕网页应用相同。Mac 应用里由主进程接管（`src/main/host-downloads.ts`）：只放行本主机页面对本主机 `file-download` 路由的下载（重定向链上每一跳都要符合），以及本主机页面自己生成的图片（同源 `blob:`、类型为 PNG/JPEG/GIF/WebP/SVG：图片查看层的「下载」与会话里 svg / mermaid 图标题栏的「SVG」），其余下载照旧一律拒绝；弹系统保存面板、默认位置是「下载」文件夹，下载中窗口（Dock 图标）显示进度，完成后 Dock 的「下载」堆栈跳一下，中断时弹窗说明。页面上所有保存（这里的「下载」、图片查看层的「下载」、图的「SVG」、迁移的导出工具）都经 `../../packages/ui/src/kit/save-file.ts`：手机 App 的桥有 `saveFile`（dev.30 起）时交给 App——安卓存进「下载」并在底部提示「已存到「下载」 · 文件名」和「打开」，iPhone 弹系统分享面板；App 报的失败照样在原处用中文说明，关掉分享面板不提示；没有 `saveFile` 时（浏览器、Mac 应用、旧版手机 App）照旧用隐藏链接。终端「粘贴」在有 `readClipboard` 的手机 App 里经 App 读剪贴板。接口见[主机服务说明](../station/service.md)的 Session files 一节。
  - 文件视图顶部有一条 28px 工具条：相对路径（有未保存改动时前面一个蓝点）、「预览 / 源码」（JSON 为「格式化 / 原文」，只对 Markdown、JSON、SVG 出现）、可编辑的文件还有「保存」，然后是「下载」和「插入草稿」（在草稿末尾加 `@路径`）。按扩展名决定怎么显示：
    - Markdown：用会话消息同一个渲染器（react-markdown + remark-gfm），不渲染原始 HTML；`data:` 图片照常显示、可点击放大，其余图片显示为文字（文件视图不按会话目录解析相对路径）。
    - 代码（ts/tsx/js/jsx/json/sh/py/go/css/yaml/md/diff/toml/rs/sql/html/xml 等）：带行号，不自动换行；横向滚动时正文从行号栏下面经过，行号栏盖在上面。语法高亮用 `refractor`（Prism 语法）。高亮模块 `code-highlight.ts` 按需加载：refractor 核心和每种语法各是一个单独的 chunk，打开第一个代码文件时才下载。token 颜色在 `code-highlight.css` 里，用主题变量写成，浅色和深色都适用。会话消息里的代码块也可以复用这个模块。
    - JSON：逐个 token 重新缩进，大整数、`1.50` 这类字面量保持原样；解析失败就显示原文，并提示「JSON 无法解析」。
    - 图片（png/jpg/jpeg/gif/webp）：读 `file-image` 路由（base64），以 `data:` URL 显示在棋盘格底上，下方是尺寸和大小；点击放大（同会话图片的查看层）。
    - SVG：读文本预览，消毒后挂进 shadow root 显示（与会话里的 ```svg 图相同，脚本和事件属性被去掉），带「预览 / 源码」切换；无法解析时显示源码并写明原因；点击放大（同上「图块和 SVG 文件点击放大」）。
    - 其他文本：用 `<pre>` 显示，自动换行。
  - 降级：
    - 文本超过 256 KB 时，只显示前 256 KB，并注明总大小；Markdown、JSON 和 SVG 在这种情况下只显示源码。
    - 超过 1,000 行或 10 万字符时不做高亮。
    - 二进制文件（415）显示「二进制文件（大小），不预览」。
    - 图片超过 5 MB（413）显示「图片过大」。
    - 空文件显示「此文件为空」。
    - 文件不存在或读取失败时，标签保留，在标签里显示原因。
    - 以上各种情况都保留「插入草稿」。
  - 编辑（owner 2026-12-04「像 VS Code 那样」「能编辑」）：主机预览给出整个文件、它的版本（字节的 sha256）且答「可写」（`writable`）的文本文件，在文件视图里直接编辑——代码和纯文本一打开就是编辑器，Markdown、JSON、SVG 在「源码 / 原文」里编辑，「预览 / 格式化」显示编辑中的内容。
    - 编辑器（`FileEditor.tsx`，样式 `file-edit.css`）：透明的 textarea 叠在同字体、同行高、同内边距的高亮层上（做法同 pi-web `FileEditorOverlay`，不加依赖），高亮用 `code-highlight.ts` 的 `useLiveHighlight`：语法加载后在渲染时同步高亮，打字时高亮层与文字始终对齐；超过 1,000 行或 10 万字符时不高亮。左侧行号栏随内容增减，聚焦时行号栏右边线变蓝。不自动换行；编辑器和最长的行一样宽、和文件视图一样高，滚动由文件视图负责，光标移动时自动滚到可见处，行号栏横向滚动时保持在左边。聚焦和光标移动带出的滚动都不会把正文停在行号栏下面：编辑器把文件视图的 `scroll-padding-inline-start` 设成行号栏宽度（随位数、字号变化，卸载时去掉）。窗口在 700px 以内时字号 16px、行高 22px，聚焦不缩放，同样不折行；手机上没有编辑器，文件只读（见「手机范围」）。
    - 按键：Tab 缩进、Shift+Tab 减少缩进（选中多行时整行处理），缩进单位按文件打开时的内容判断（以制表符缩进的文件、Makefile、Go 用制表符，否则取最常见的空格步长，默认 4）；回车保留上一行的缩进；先按 Esc 再按 Tab 离开编辑区，再按一次 Esc 交给面板（收起）。撤销 / 重做用浏览器自己的（Ctrl/⌘+Z、Shift+Ctrl/⌘+Z、Ctrl+Y）：缩进和回车都经 `execCommand('insertText')` 写入，算一步撤销；标签切走再回来是新的编辑器，撤销记录从头开始。
    - 换行符：textarea 只有 LF，所以 CRLF 文件按 LF 编辑、保存时换回 CRLF；CRLF 与 LF 混用的文件只读。文件开头的 BOM 原样保留。
    - 保存：Ctrl/⌘+S（焦点在文件栏任意处，包括标签和文件树）或「保存」。保存带上打开时读到的版本（`PUT file-text`，`If-Match`）；主机发现文件已被别处（AI、终端）改过就拒绝，文件视图顶部显示「文件已在别处改动」和两个选择：「重新载入」丢掉这里的改动、读入现在的文件；「仍然覆盖」用 `If-Match: *` 写入。保存中继续打字的内容保存后仍算未保存。其他失败（文件已不存在、超过 256 KB、无权改写、会话只读、主机维护中等）在顶部用中文说明，改动保留。
    - 未保存的改动：文件视图的路径前和文件标签上各有一个蓝点（标签的读屏名称带「未保存」）。改动按会话、按文件留在页面里（`file-edit.ts`）：切标签、收起文件栏、换会话或窗格都不会丢；换走时用提示告知「某目录里有 N 个文件的改动未保存」，回到该会话时标签带着蓝点回来（client-state 已不记得的标签会补回）。关闭有未保存改动的标签先问「保存 / 不保存 / 取消」；关页面、刷新或跳到别的地址时浏览器先确认（`beforeunload`，只在有未保存改动时挂上）；Mac 应用里由主进程弹窗问「离开 / 留下」（`src/main/index.ts` 的 `will-prevent-unload`）。
    - 只读并写明原因：超过 256 KB（只拿到前 256 KB）、主机不能改写（无写入权限、文件有其他硬链接、会话所在的工作空间已注销）、换行符混用。二进制、图片照旧只显示。主机预览没有版本时（不支持编辑的主机）照旧只读、不加说明。
    - 「在文件浏览器里打开」带行号时，编辑器里同样给该行加底色、行号加粗，并滚到该行。
    - 暂不支持：新建、重命名、删除文件，多光标，查找替换。
  - 读取与保存接口：`GET /api/sessions/<id>/files`、`file-preview`、`file-image`、`file-download` 和 `PUT /api/sessions/<id>/file-text`，见[主机服务说明](../station/service.md)。
- 终端（dev.30 前叫 Shell）：每个终端一个标签「终端 N」（编号只增不减），标签上的圆点表示连接中（含重新连接中）、运行中、已退出或出错，提示里是主机名、起始目录和状态。
  - 第一次打开终端栏时自动在工作空间根目录（原生主机是运行账户的主目录，各工作空间都在它下面）启动「终端 1」；`HOME` 仍是主机自己的（dotfiles、Harness 配置照旧）。header 的「+」在工作空间根目录新建终端；「+」旁的下拉菜单有「在工作空间根目录新建终端」和「在会话目录新建终端」（当前会话的目录，没有打开会话时不可用）。标签提示里的起始目录写「工作空间根目录」。根目录不可用时终端不启动，标签显示「工作空间根目录不可用，终端未启动。」和「重新启动」。
  - 颜色与历史（rc.1，主机服务端，桌面与手机相同；详见[主机服务说明](../station/service.md)「Terminal shell」）：提示符带颜色，在 git 仓库里显示当前分支；`ls`、`grep` 带颜色，有 `dircolors` 的配色，`COLORTERM=truecolor`。终端读主机 `HOME` 下你自己的 `~/.bashrc`（它的提示符和别名优先），但 `PATH` 最后仍设回主机的值（`~/.local/bin` 在最前，与会话和工单步骤看到的工具一致）；`~/.bashrc` 装的 `PROMPT_COMMAND` 之类的钩子之后可能再改 `PATH`，这由你自己的配置决定。命令历史追加到主机 `HOME` 下的 `~/.bash_history`（0600，多个终端共用；以空格开头的命令和重复的命令不记）。
  - 每个页面最多 4 个终端，满了「+」置灰；整台主机最多 8 个（含其他页面和登录），超出时显示主机的说明。
  - 一次输入（如一次粘贴）整段发送或整段不发送：超过 64 KB 时提示「一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。」；等待发送的输入已满时提示「终端输入队列已满，此次输入未发送。」，队列排空或下一次输入被接受后提示消失。
  - App 按主机连接挂载终端栏，只在换主机或关闭页面时卸载：切到别的大类、收起右侧栏或换会话时，终端继续运行。每个终端常驻，非当前的标签只是隐藏。
  - 配色（dev.31，设置 › 界面 › 终端 › 主题，`terminal-themes.ts`，存在主机界面状态的 `terminalTheme`）：十个选项，每个是一块用该主题颜色画的小预览（提示符、一行列表和 16 个 ANSI 色块），名字在预览下方。「默认」是原来的深色，也是默认值，没选过的终端完全不变；「跟随界面」在浅色、雾青界面下用 GitHub Light，深色界面下用默认，界面主题一变就跟着换；其余是 One Dark、Dracula、Nord、Solarized Dark、Solarized Light、Gruvbox Dark、Tokyo Night、GitHub Light，色值取自各主题的上游仓库（来源和许可写在 `terminal-themes.ts` 的主题表旁，出处、版权行与许可原文见仓库根目录的 `NOTICE`）；Solarized 上游各有一档与背景同色、写出的字看不见，这里为可读性改了：Solarized Dark 的亮黑用 base01 `#586e75`，Solarized Light 的亮白用 base1 `#93a1a1`。选中即时生效于所有已开的终端（xterm 的 `options.theme`），终端栏的底色、退出或重连时的提示行和按钮也随之换色（`--pf-term-*`，由主题的前景色混入背景色得出；「默认」沿用原来的颜色）。手机上预览排在「主题」下方，一行两个。
  - 标签的 ×（或 Delete、鼠标中键）关闭标签并结束其中的进程（重新连接中的也立即结束）。终端退出后标签保留，显示原因和「重新启动」（在原目录换一个新终端）。关掉最后一个标签后不会自动新建，显示「新建终端」。
  - 断流（网络抖动、电脑睡眠）不结束终端：主机让它继续运行并保留最近 1 MiB 输出，最多 30 分钟（桌面与手机相同；station/service.md「Event stream」）。终端面板只把标签标成「正在重新连接」，断线由页面顶部的连接状态条显示（其「立即重试」立即重新接回），输入暂停，按 0.25/1/2/4/8 秒、之后每 10 秒重试，接回后补上断开期间的输出再继续；超出 1 MiB 的部分显示一行「[更早的输出超出主机缓冲，未能恢复]」。断流时正在发送的那次输入会丢失。超过 30 分钟、主机重启或主机已结束它时显示「终端已结束：主机已重启，或断开超过 30 分钟。」和「重新启动」。
  - 刷新页面（或断开后重新连接同一主机）时，运行中的终端标签记在这个浏览器标签的 sessionStorage 里（按主机名），终端栏把它们接回来、重放主机保留的输出，不新建终端；新开的窗口不接回。同一终端同时只属于一个页面：另一个页面接回后，原页面的标签显示「终端已在另一个页面接回。」。关掉浏览器标签或窗口时终端不会立即结束，30 分钟内没人接回才由主机结束。
  - 手机上（`usePhone`：手机 App，或宽 ≤700px 的触屏浏览器；桌面不变，`mobile-terminal.spec.ts`）：
    - 标签栏高 44px，右侧多「A−」「A+」：只改这个面板的终端字号（10–20px），不写进设置；状态行显示「字号 N · 约 M 列」。
    - 终端下方是状态行和按键条：Esc、Tab、Ctrl、Alt、↑↓←→、`|` `~` `/` `-`、「粘贴」，末尾固定「收起键盘 / 打开键盘」。Ctrl、Alt 是粘滞键：按一下高亮，状态行显示「Ctrl 已按下，作用于下一个键」，只作用于下一个键（按键条的键、键盘按键、输入法上屏的字；输入法正在组字时，第一个字母立刻按组合键发出，上屏时去掉这个字母），再按一下取消；发出后状态行显示「已发送 Ctrl+C」。方向键按终端的光标键模式发送（less、vim 里是 `ESC O A`）。字节与按住修饰键时 xterm 发的相同（`terminal-keys.ts`）。
    - 按键条、菜单和 A−/A+ 的按钮按下时不抢焦点，软键盘不会因此收起或弹出。
    - 长按终端（500ms、移动不超过 8px）在手指处弹出菜单：复制（未选中时置灰）、粘贴、全选、复制全部可见内容（手指拖不出选区，用它复制屏上的行）、选择文字、清屏；菜单不抢焦点，点菜单外关闭，返回键先关菜单。长按松手时浏览器补发的鼠标事件被吞掉，不会清掉选区。
    - 「选择文字」在终端上盖一层文本视图：内容是打开那一刻整个缓冲区（回滚加屏上）的纯文本，超过 5000 行时只显示最后 5000 行，顶栏下方注明「只显示最后 5000 行（共 N 行），「复制全部」复制全部内容。」（回滚最多 10 万行，整份排版会让手机卡一两秒），xterm 折行的长行合回一行、按视图宽度自动换行，字体、字号（随 A−/A+）、配色同终端，打开时停在末尾；它是快照（顶栏写「快照 · 不随终端更新」），之后的输出不进来。文字用系统自己的方式选（长按出选择柄和系统的「复制」菜单）；顶栏「复制所选」复制视图里选中的部分（没选中时状态行提示先长按选中），「复制全部」复制打开那一刻的整个缓冲区（含未显示的更早行），成功时状态行同样显示「已复制 N 行」；「关闭」或返回键关闭。打开时软键盘收起（打的字不会进到下面的终端），关闭后只有打开前键盘在的才弹回来。桌面没有这一项（鼠标可直接拖选）。
    - 「粘贴」经手机 App 的 `readClipboard` 读系统剪贴板（App 不允许页面自己读）；没有它时用浏览器的读取；都读不到时提示「无法读取剪贴板，请用输入法自带的剪贴板粘贴。」。
    - 软键盘弹起或收起只改变终端行数，选区保留（xterm 本会在行数变化时清掉选区）；双击选中一个词后，xterm 写进隐藏输入框的选中文字立即清掉，下一个用输入法组字的词不再丢失（M-SPIKE 缺陷 A、B）。
    - 断流时终端上方显示「已断开 · 30 分钟内重新连上可接着用」和「重新连接」（与连接状态条的「立即重试」相同，立即重试所有断开的连接）。
  - 命令以主机账户的权限运行。主机侧的路由与限制见[主机服务说明](../station/service.md)的 Event stream 一节。
- 团队消息：不分标签，header 保留标题，高度相同；刷新按钮只写「刷新」（可访问名仍是「刷新团队消息」）。页面可见时每 15 秒在原处重读一次会话列表（未读数随之更新）和打开的对话，页面重新显示时立即重读；后台重读失败时保留已显示的内容。

## 工作流

左侧栏「工单」「记忆」下的「工作流」按当前工作空间和项目列出工厂、本工作空间与 AIHub 可安装车道，可按名称搜索。没有项目绑定时仍可编辑本地车道。工厂文件只读，保存会在工作空间 `.polyforge/workflows/<名>/` 写入自己的副本。同名时副本优先，恢复会删除该副本。手机只读，可返回列表。

输入新车道名可新建空模板，或打开车道后复制。按 `LANE.md` 的步骤顺序与 `back` 绘图，编辑头、正文和说明，保存时检查格式。已绑定项目还可发布或从注册表安装。「分析」查看各项目的历史统计和建议；选中改进意见后在该工作空间的普通会话中预填问题，核对后再发送。

## AIHub

左侧栏「工作流」下的「AIHub」（`dashboard/`，polyforge#286 dev.30；设计 v2 的 dev.30 部分，dev.31 起「哪台机器在跑什么」来自 AIHub 的实时数据）是只读大盘：选一个 AIHub（标题「AIHub」后面的下拉，选项只写 AIHub 名、内置的写「内置 AIHub」，字段名「AIHub」是它的可访问名；只有一个时只显示名称；不可用的标「（不可用）」；页面没有说明行，UI-COPY），显示这台主机为它保存的密钥能读到的全部项目，不看本机绑没绑；管理员读全部，成员读自己的项目，限定项目的密钥只读那一个，顶部写「以 X 身份（管理员／成员）」与「此密钥仅限项目 X」。数据全部来自主机的 `GET /api/dashboard*`（[主机服务说明](../station/service.md)「AIHub 大盘」），页面不发任何写请求，也没有任何修改按钮：要改的地方都是「去设置 ›」（`openSettings` 带 AIHub、项目、密钥定位落到对应页），或「在「工单」中打开 ›」（项目绑定了本机工作空间时）。

- 子页：运行态势、执行、执行池、项目、模型与 harness（dev.31；桌面在左侧一列；页面宽度 700px 以内时变成顶部一行横向标签，五个在 360px 宽内放得下，更多时可左右滑，当前项下划线）。
- 手机（polyforge#318，`onPhone`：手机 App 任意宽度，或 700px 以内的触屏浏览器）只有「运行态势｜我的工单」两段，固定「只看我的」：子页和视角只存在这次打开的页面里，不写 `dashboardTab`、`dashboardLens`（界面状态与电脑共用，电脑上存的选择也不影响手机）。页头一行：两段子页（标题「AIHub」只给读屏）、AIHub 下拉、「⋯」（刷新、管理 AIHub 连接，以及「以 X 身份」和更新时间）。运行态势只有四张数卡（我的运行中、我的排队、失联、限流中；受阻和暂停在我的工单里）和需要关注的前 10 张，没有「v0.4 M1 起提供」那行和「我的执行」；我的工单顶上一行四个状态，没有筛选和分组，每张工单一张两行卡片（「#号 标题」加标记，「项目 · 工作流 · 步骤 · 已运行」），本步超过 60 分钟的标「超 60 分钟」；点卡片整页换成只读详情，标题行是「← #号 标题」，返回键回列表。没有执行池、项目、模型与 harness、视角和各处「去设置 ›」（只留未连接、不可用、密钥被拒时去 AIHub 连接的那个）；AIHub 版本过旧、不支持只看我的时写明请在电脑或平板上用运维视角查看。
- 疏密（owner 2026-12-05）：能一行放下的不拆成两行。执行的四个状态与工作流（运行中另有步骤、harness、模型、机器）筛选、分组同在一行，宽度不够才折行，下拉最宽 180px；下拉旁边不写字段名（UI-COPY R1，字段名是可访问名）：未筛选时写「全部工作流」「全部步骤」「全部 harness」「全部模型」「全部机器」，分组写「不分组」「按项目分组」「按 harness 分组」等；顶栏的「项目」下拉写「全部项目」，在「项目」子页上不显示（那里左侧列表就是选择器）；执行池的机器、操作者、角色、启动方式、版本、心跳、状态不在词中间断行；项目详情里成员与角色同一行；详情代替列表时「返回列表」与标题同一行，详情的字段名（含「harness · 模型」）不折行。窄窗格里（页面 700px 以内；手机另见上一条）执行的状态单独一行、六个下拉两两一行；表格变成的卡片每个字段一行：列名在左，值和它的附注（工作流、本步已运行多久）接在右边，工单名作卡片标题、不带列名，没有标记的卡片不出「标记」；项目分布、现在在跑这类小表的卡片，项目（或模型）一行，数字并排一行。
- 实时数据（dev.31）：各主机随心跳上报自己正在跑的作业（`pf fleet live`），主机最多每 10 秒读一次 AIHub 的这份数据，各子页共用：每张运行中工单的步骤与轮次、harness·模型、本步开始时间、是否在等限流退避，管理员另外看到每台机器的槽位与摘下状态。本机的作业也从这里读，列表不再逐张读取步骤。某台机器的版本不上报时，它的工单写「该机器版本不上报（vX）」（能读到机器列表时带版本）；AIHub 版本不提供实时数据时，运行中的步骤与模型列写「—」并注明「此 AIHub 版本不提供实时数据」，相关的数写「—」，不另找别的读法。所选 AIHub、子页与视角存在界面状态 `dashboardAihub`、`dashboardTab`、`dashboardLens`，右侧栏开合存在 `dashboardPanel`（默认收起）。
- 视角：「运维视角」读你能读的全部；「只看我的」只留我提的、指派给我的、在我操作的机器上跑的（这句是按钮的描述，悬停可见、读屏会读，不再另出一行提示条）（dev.31 起由 AIHub 按密钥对应的用户筛选，即 `pf queue --mine any`）。没选过时管理员默认运维视角，其他人默认只看我的；切换后记住。只看我的的运行态势是 6 个「我的」数，其中「我的排队」是真实计数，点它进入执行页的排队；执行页的四个状态（含排队）都只列我的。AIHub 版本过旧、不支持按我筛选时，只看我的显示「此 AIHub 版本过旧，不支持「只看我的」……」，不会把全部工单当成我的显示；运维视角照常可用。
- 运行态势：能算的数是真的（运行中、排队深度、排队已等待 p50/p95——按进入排队的时间近似、机器失联（管理员），dev.31 起加上来自实时数据的：管理员看到的已用／总槽位与失联机器另持有的张数、限流中）；以后才有的数（吞吐、成功率、token、成本、卡住超时、失败）不占卡片（owner 12-06，取代设计 v2 B4 的虚线框）：所在区块底下一行小字「v0.4 M1 起提供：每小时吞吐、成功率、今日 token、今日成本」（异常汇总、只看我的各一行），原因在悬停提示里，不出示意数字。需要关注一张工单一行、原因并列，顺序由主机排好（持有机器失联 > 受阻 > 限流中 > 暂停），最多 8 行。点「运行中」「排队深度」「机器失联」「限流中」进入执行页的对应状态与「仅看」标签。
- 执行：运行中、暂停、受阻、排队（可执行）四个状态带计数（读到 200 张还有下一页写「200+」）。运行中（dev.31）一次读全部（最多 200 张），每张带实时数据，列为工单｜项目·工作流｜机器｜已运行｜步骤（本步已运行多久）｜harness·模型｜标记（限流中、失联）；按步骤、harness、模型、机器筛选，按项目、工作流、机器、步骤、harness、模型分组，都按全部运行中工单算（组头写这一组的总张数），页面每页显示 25 张。暂停、受阻、排队每页 25 张，游标原样交回主机，「第 1–25 条，共 N 条」（按工作流筛时没有总数），分组（项目／工作流／机器）只在本页内。项目（顶栏）与工作流在主机筛；按已运行（排队按已排队）降序。「已运行」写的是本次会话已运行多久；实时数据带来了当前步骤的开始时间且本步已运行超过 60 分钟时，这一格标黄并写「本步已超过 60 分钟」（固定阈值；正好 60 分钟不标，开始时间未知也不标）。点一行在右侧（窄页面上代替列表，「返回列表」或 Android 返回键回列表）显示只读详情（没有值的字段不列，UI-COPY R3）：任何机器上的当前步骤与 harness·模型（实时数据）；本机作业的步骤列表每 30 秒读一次，别的机器的步骤列表点「读取一次进度」才读一次（经中继，有配额）。
- 执行池：还没有执行池，页首写明各项的起始期；管理员看到全部机器（操作者、角色、启动方式、版本、心跳、槽位（已用/上限 · 等待）、状态（正常／失联／升级前已摘下等，dev.31 来自实时数据；不上报的机器写「该机器版本不上报（vX）」）、正在执行，「N 张 ›」进入执行页并带「机器：X」），汇总行加上报机器的总槽位与已摘下台数；其他人只看到正在执行自己可见工单的机器。模型与 harness（dev.31）：「现在在跑」按 harness·模型列出在跑、限流中的张数，点一个模型进入执行页的运行中并按它筛选；24 小时与 harness 版本的统计 v0.4 M1 起提供。项目：可读项目列表与所选项目的说明、我的角色、成员、仓库、最近 20 张工单、本机绑定和「现在：运行 · 排队 · 受阻」。
- 刷新：页面可见时运行态势、执行的运行中、模型与 harness 每 10 秒（主机对实时数据一次读取保留 10 秒），执行的其他状态与执行池每 30 秒、项目每 120 秒读一次；页面隐藏时不读，回到前台立即读；「刷新」立即重读。读失败时写明原因，可「重试」和「复制详情」；没有 AIHub、AIHub 不可用、内置 AIHub 未运行、密钥被拒、AIHub 版本过旧各有一句说明（除版本过旧外都带「去设置 ›」）。手机上（手机 App 与手机浏览器）这几个「去设置 ›」同样打开设置里的对应页，返回回到大盘。
- 旧的独立 AIHub 页（左下角「aihub」链接打开的那一页）和它用的工单深链参数已删除，旧地址不重定向：主机对 `/app/` 下不带扩展名的路径一律返回主界面。

### 共享 AIHub 的版本与升级（Mac 应用，polyforge#302，rc.1）

设置 › AIHub › 某个共享 AIHub 的「详情」里，「连接」下面一节「版本与升级」（`src/renderer/settings/AihubUpgrade.tsx`，文案 `src/shared/aihub-upgrade-copy.ts`）。只在 Mac 应用里出现（要用它的 SSH 通道；浏览器、手机、rc.1 之前的 Mac 应用都不显示），并且只给这台主机的密钥是该 AIHub 管理员的那个 AIHub 显示；内置 AIHub 不在这里升级（它随 Bundle 走）。

- 「设置 SSH 登录…」：以 root 登录 AIHub 所在的服务器（应用公钥，或只用一次的密码把应用公钥加进 `/root/.ssh/authorized_keys`；首次连接先核对服务器指纹），登录按 AIHub 地址（origin）存在这台 Mac 的 `userData/ssh/aihub-targets.json`（`SshStore.saveAihubTarget`，与主机的 `targets.json` 分开）。同一台服务器已存过主机的 SSH 登录时，表单按它预填。「忘记 SSH 登录」只删这一条。
- 「检查」：主进程（`src/main/aihub-upgrade.ts` `AihubUpgrader.check`）用应用密钥登录，读服务器的架构、入口为 `/aihub` 的运行中容器及其 `-version`、服务器上正在进行的演习或升级，再读所选频道签名的 `aihub/<arch>/manifest.json`（`src/main/aihub-source.ts`，amd64 与 arm64）。只读，不启动任何东西。所有容器都已不旧于频道的版本（按发布顺序）时写「已是最新版本。」、不给「升级…」。
- 「升级…」：一个对话框。服务器上有多个 AIHub 容器时先选一个；随后自动演习（`deploy.sh v<版本> --on-server --package <目录> --dry-run`，服务器上只读），显示计划（当前版本、新版本、要执行的 SQL、备份位置、会删掉的旧备份；备份只留在服务器上）；输入新版本号后才能点「升级」，升级只接受这个应用最近一次演习过的版本和容器，删除的旧备份必须正好是演习计划列出的那些（`--confirm-prune`）。没有回退按钮：新版本没通过验证时 deploy.sh 自己回到原来的版本（退出码 10，写「新版本没有通过验证，已自动回到原来的版本。」）；11 写状态不明和日志路径，3 写另有一次部署在进行，其他失败写 deploy.sh 的原因，「详情」里是日志最后 20 行。
- 服务器上的做法（`src/shared/aihub-upgrade.ts`）：工作目录 `/var/lib/polyforge-aihub-upgrade`。镜像存档和部署包由服务器自己用 `curl --proto =https` 从频道下载、`sha256sum -c` 核对（不符即删除，什么都不运行），部署包解到 `<版本>/`，存档硬链接为其中的 `image.tar.zst`；deploy.sh 用 `setsid` 脱离 SSH 会话运行，输出写 `runs/<UTC>-<drill|upgrade>-<版本>.log`（启动前先建好空日志，报出日志路径时它一定已经存在），结束时追加 `@exit <退出码>`，`current` 记着这次运行。
- 演习和升级是 Mac 主进程的任务，每个 AIHub 地址一个（桥成员 `aihubTargets` / `saveAihubTarget` / `forgetAihubTarget` / `checkAihubUpgrade` / `startAihubUpgrade` / `aihubUpgradeJob` / `dismissAihubUpgrade` / `onAihubUpgrade`）。任务每 2 秒读一次日志的新行；连接断了就重新登录接着读（5 分钟内连不上才停下，并写明运行仍在服务器上继续）。运行本身不依赖这个进程：关闭对话框、关闭设置或退出应用都不会中断它，所以退出时不询问；之后「检查」会显示「服务器上有一次升级（X）正在进行」，「查看进度」接着跟。结果保留到关闭结果为止，只存在内存里。
- 这些入口只在 Mac 应用进程里（preload 桥 → 主进程 IPC），step agent 运行在主机上，访问不到；主机与 AIHub 都没有新增路由。
- 测试：`test/aihub-upgrade.test.ts`（主进程任务，真 sh 跑服务器脚本，假 docker/curl/deploy.sh）、`test/aihub-upgrade-scripts.test.ts`、`test/aihub-source.test.ts`、`test/remote-install-upgrade.test.ts`（保存登录与经真 SSH 的检查）、`test/aihub-upgrade.spec.ts`（页面，假桥）。
- 验收（手动，只对测试 AIHub）：`test/aihub-upgrade-kiri.mjs drill|upgrade` 用这个主进程任务本身（真 ssh2 登录、真服务器脚本、服务器上真跑 `deploy.sh --on-server`），频道指针由一次性密钥签名，存档与部署包由服务器经 HTTPS 下载；环境变量见文件头。它不在任何测试套件里（要 Docker 和准备好的服务器）。服务器侧的行为由 `test/deploy_package_test.go` 覆盖。

## 调试面板

桌面是右侧栏的第 5 个面板：顶栏工单、团队消息、文件、终端之后的「调试」图标（虫子）开关它，和另外四个一样占右侧栏、记在界面状态里（每个中心页各记各的，`SidePanelChoice` 的 `debug`），内容单列、自己滚动，最上面是「主机资源」卡（见下）；手机（Android、iPhone 应用和 700px 以内的触屏）在「设置 › 主机 › 调试」，同一组件单列显示，没有主机资源卡，桌面记下的「调试」到手机宽度时不显示。每类设备只有一个入口，同一页面最多一个面板（`src/renderer/debug/`，按需加载的分块；polyforge#286 dev.31，右侧栏与主机资源 polyforge#315）。

- 只读：面板每秒读一次本页自己的登记（`../../packages/ui/src/kit/page-debug.ts`：请求、事件流、观看，不发请求）；打开且页面可见时每 2 秒请求一次 `GET /api/workstation/debug`（[主机服务说明](../station/service.md)「调试快照」），同时最多一个、5 秒放弃。页面隐藏就暂停（显示「已暂停（页面隐藏）」），重新可见立即读一次；关闭或换到别的面板即停，读到的值丢弃。它不调会话接口、不 lease、不开或续任何流；桌面开关只像另外四个面板一样记下右侧栏开着哪个，手机的这一页不记成下次打开的页。
- 刷新调试快照用自己的最小请求，不经页面传输（无应答会让连接状态条的「短请求」链路显示断开）也不经 `fetchWithLogin`（401 会弹出登录框）：连接池占满时调试请求本身也会超时，面板不能因此改变页面。它是 `shared/connection-status.ts`「每条链路都报告」里唯一的例外；401 只在面板里说一句。
- 主机资源（桌面，`debug/HostResources.tsx`、`debug/resources-state.ts`）：面板显示且页面可见时每 5 秒请求一次 `GET /api/workstation/resources`（主机服务说明「主机资源」），同时最多一个、4 秒放弃，同样不经页面传输与 `fetchWithLogin`。显示的是**主机容器能用的上限**和它的用量：CPU（已用核数曲线、上限、容器创建以来「累计被限流 N 次」）、内存（右上角是「已用」，与环形图同一口径；环形图：已用＝anon＋kernel、缓存、可用，上限、「累计因内存不足结束 N 次进程」；读不到已用时右上角是 memory.current 并注「（含缓存）」）、网络（接收与发送速率曲线、网卡名）、磁盘（每个设备一行：挂载点、同设备的其他挂载点、已用/总量，读不到写「读不到」；容量是所在磁盘的，与那台机器上的其他程序共用）、读写（整个容器合计的读取与写入速率；根目录是 overlay，没有自己的块设备，所以不分挂载点）。「主机资源」标题右边是时间范围下拉框（最近 5 分钟 / 10 分钟 / 15 分钟 / 60 分钟 / 6 小时 / 24 小时，默认 5 分钟），选择记在本页来源的 localStorage（`polyforge.resources-window`），每台主机的页面各记各的。打开面板、换一档、或隔了 12.5 秒以上（页面隐藏后）的那次请求带 `?window=`，取回主机常驻采样的历史（主机服务说明「主机资源」：最近 1 小时 5 秒一点，更早的 1 分钟平均），其余照旧每 5 秒一次不带参数：速率由相邻两次读数的差按主机时钟算，追加到曲线上，早于所选窗口起点的点丢掉，面板关掉即丢弃。曲线按时间画在窗口内，下方左右标起止时间（不是当天的带日期）；没有数据的时间留空：两点之间缺的时间超过较长一点跨度的 1.5 倍就断开（两次读数相隔超过 12.5 秒不算一点），前后都断开的单独一点画成小圆点；窗口起点早于主机服务启动时，卡片顶部写「自主机启动起记录（时刻），更早的部分留空」。CPU、网络、读写三条曲线跟窗口走；内存、磁盘是当前值，不受窗口影响；cgroup v2 没有按核的数据，不画每核条。没设上限时上限是内核看到的总量，标「未设上限，按整台服务器」；读不到时写「读不到 CPU 上限」「读不到内存上限」，网络与读写整张不显示；旧主机没有这个路由（404）时写「此主机版本不提供资源数据」，其余照常。卡内各格（CPU、内存、网络、磁盘、读写）和面板各节一样上下单列排列（owner 参考图 settings-v2/13.png）；曲线手写 SVG、主题色，第一条线实线、第二条虚线并带图例。
- 分三节：本页面（外壳、协议、HTTPS 与是否本机回环、可见性、连接状态（只在断开或有待发消息时显示，正常由顶部判定说）、进行中的请求与统计、调试轮询的往返、本页观看）、事件流（状态、时间、帧、频道、上次结束、本页的流在主机上、本浏览器在这台主机上的全部流、主机合计、终端，HTTP/1.1 下加一张 6 格连接表）、主机（服务运行时间与维护；「维护阻挡」：这时会挡住主机更新的每一项——进行中的写请求（个数、最久的路由与时长）、Harness 安装、终端、Claude 登录、GitHub、对外访问、主机环境、容器引擎、系统软件包、重建环境，以及锁定的会话（按标题）；本次启动以来用过的会话：运行时、本轮、排队、工具、等待输入、后台、观看者、占用（另标「锁定」与「运行时报告忙」）、日志、上次事件、上次退出，最多 50 行）。只显示状态、计数和时间：请求路径只到 `/api/<第一级>`，不显示提示词、消息、路径、配置值、主机名或地址、令牌、流 id、错误原文；会话行显示侧栏同名标题（取自页面自己的列表）。
- 顶部判定：正在读取… / 已暂停（页面隐藏）/ 问题：N（有错误为红，否则黄）/ 等待主机… / 正常。问题只在有时列出，先错误后警告：调试请求超时、变慢、登录失效、HTTP 错误、网络错误、应答不对；HTTP/1.1 下本浏览器至少占了 6 个连接中的 5 个（黄）或 6 个（红，只计已等待 1 秒以上的请求）；本页请求超过 25 秒；连接断开超过 2 秒（与连接条同一门槛）；事件流断开待重连；事件流 4 秒无数据（错过两次心跳，第三次时页面重开事件流）；主机上没有本页的流或会话的观看者（只用请求发出前就有的事实核对）；积压 ≥ 1 MiB；主机流数 ≥ 56；面板打开后主机拒绝过新流；会话运行时启动或消息等待 ≥ 30 秒；10 分钟内有运行时被系统强制结束。判定在 `debug/debug-state.ts`，每条的临界都有单测。
- 「复制 JSON」：`{kind: 'polyforge-debug/1', copiedAt, page, server, poll, issues, versions?}`；`page.outages` 是本页最近 20 次断开（开始时间、时长，进行中为 null、涉及的链路，不含原因原文），`page.stream.ends` 是事件流各种结束原因的次数；主机应答按白名单重建，会话只放 id（问题文字里也是），不含标题、流 id、地址和错误原文；版本只放页面已读到的（主机 Bundle 版本、手机应用自己的版本），不为此新增请求。
- 打开时焦点到它的 ✕「关闭调试栏」；Escape 在右侧栏内时关闭它，焦点回到图标（与另外四个面板相同）；宽屏下输入框里的 Escape 照旧。面板渲染出错只显示「调试面板无法显示，请关闭后重新打开。」，不影响页面。
- 测试：`test/debug-state.test.ts`、`test/page-debug.test.ts`、`test/resources-state.test.ts`（单测），`test/debug-panel.spec.ts`、`test/host-resources.spec.ts`（桌面）、`test/mobile-debug-panel.spec.ts`（手机三档）、`test/debug-pool.spec.ts`（真实主机上开到第 6 个标签复现 10-21 的连接占满）。
- 不开面板的 HTTP/1.1 提示：页面按 HTTP/1.1 加载（`protocolOf`，与面板「协议」一栏同一判断），且本页事件流打开时主机在首帧里给的「本登录此刻打开的流数」（`{type:'stream', id, mine}`，含本条，与调试快照的 `mine` 同一计数）≥ 5 时，连接状态条的位置显示「本浏览器已开 N 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口」，带 ✕；连接条有断线或「已重新连接」要说时先让给它。不发请求、不加定时器（`packages/ui/src/kit/browser/page-stream.ts` 的 `loginStreams`，`src/renderer/ConnectionBar.tsx`）；h2 下、主机不给计数（旧主机）时都不出现。关掉后本页这次不再出现，刷新后重新判断。局限：只有作为第 5 个及以后打开（或断线重连）的页面会提示，之前打开的页面握手时数不到 5，不提示。测试：`test/connection-status.test.ts`、`test/page-debug.test.ts`（单测），`test/pool-hint.spec.ts`（真实主机，纯 HTTP 与 h2 各一路），`test/mobile-connection-bar.spec.ts`（手机三档）。

## 运行态

顶栏「运行态」按钮打开右侧栏（`RunPane.tsx`），上下两部分：

- **正在运行**：一排票卡，在面板内按内容适配宽度，可横向滑动；目标最多两行，类型和状态标签不折行。工单卡显示当前步骤，任务卡有耗时时显示耗时。右上角的项目管家标签同时切换管家会话并筛选票卡；「全部卡片」只取消筛选，不切换当前管家。票卡有三种：本机运行中的工单（`/api/polyforge/cards`）、运行中的任务（`/api/polyforge/tasks`，不带 `workspace`），以及分析已完成、等你确认的工单（标「分析」：各已登记工作空间的 `GET /api/polyforge/work-items?status=needs_owner` 里，有车道或待选车道、不是版本票的那些）。打开时读一次；有东西在跑且页面可见时每 15 秒再读一次；收起、页面在后台时都不读。「刷新运行态」重读票卡和管家，已打开的详情和焦点都不动。读取中显示状态行，失败显示警示、主机给的原因和「复制详情」，没有票卡时显示普通提示。
- **点票卡**：在右侧栏左边弹出详情浮框（`RunFlyout.tsx`）。桌面上的工单详情最宽 812 px；左侧太窄时允许覆盖部分右侧栏，但不会超出视口。浮框不是模态的，再点同一张卡、点「✕ 关闭」或按 Esc 都会收起。工单卡按 AIHub、项目与工单 id 读 `GET /api/polyforge/runs/{wi}`。浮框显示当前步骤、模型、冻结车道的主路径和返工箭头、轮次、决定台账与证据。点「查看 … 会话」按会话历史阅读步骤记录，可加载更早记录。下方保留「步骤设置」和「打开工单」。任务卡的浮框是报告摘要和「在任务页查看」。任务标题（包括工单页的任务列表和详情）由主机提供，不取提示词；新分析任务显示分析的票号和目标，旧记录无标题时显示分析关联的工单 ID 或任务 ID。分析卡的浮框是正文「## 分析」一节，加上工单页同一个「待人回答」框（`PrepDecision`：「按建议放行」「回答并重新分析」，需要时还有「同意立项」）；处理完浮框关闭，票卡重读。
- **步骤设置**（`StepSettings.tsx`）：每一步一行。模型列是 Harness → 模型 → 思考三级下拉，和会话输入框下方用的是同一个组件 `SessionModelControls`；可以加回退模型，也可以删。另有跳过开关（不能跳过的步骤、已开始的步骤是灰的，悬停说明原因）和来源列（车道默认、主机默认链、项目配置、本票覆盖；本票覆盖还写出谁、何时设的）。来源列中的下次派发模型按顺序编号，一模型一行。改动立即用 `pf override` 写入（主机的 `/api/polyforge/override`），从该步的下一次派发起生效。
- **管家**：每个项目一个标签（`GET /api/butler`），标签上的角标是该项目「待你确认」的件数，没有模型或已停止时再加一。状态行写在跑或停的原因、上下文用量 / 阈值、第几个会话、上次交接时间和模型，后面是「手册」和「重启」。「手册」打开 `ButlerHandbook.tsx`：项目手册存在 AIHub、可编辑；通用手册是本机副本，可编辑，也可「恢复出厂」。「待你确认」卡片写背景、建议和选项：点选项或发送文字答复经 `POST /api/inbox/ack` 交给管家，卡片变灰；点「我来说」会把光标放进管家会话的输入框。下面是管家会话本身，用的是会话页同一个 `SessionPanel`。这个会话不在会话列表里，连接先经 `butlerSession` 认领它。

顶栏「运行态」按钮上，蓝色数字是进行中的工单数（`GET /api/polyforge/running`，按 host 事件刷新）；红色数字是所有项目「待你确认」的件数，加上没有模型或已停止的管家数（`GET /api/butler`，随管家和 owner 信箱事件更新）。手机上运行态栏和详情都整屏显示，按钮是 44 px 的触控目标。主机接口的形状见 `src/renderer/butler-client.ts`。

工单页详情里，状态为「待人回答」（准备期把问题交给人，问题在工单评论里）的工单给两个操作：「按建议放行」把每条推荐记进工单的「已定」并转为就绪；写下回答后「回答并重新分析」把回答记进「已定」、工单回到草稿，由分析更新方案。需要维护者同意立项的工单（主机的行带 `approval`：AI 发起的，或管家建的而没有指定执行人 `claim_for` 的）另有「同意立项」勾选框，勾上才能放行（只有维护者能同意，AIHub 会拒绝其他人）。两者都经主机的 `POST /api/polyforge/prep`（进程内的 `pf file analysis confirm|answer`）。待人回答的框里先列出分析的「问人清单」，每条前面写它命中的触发（站点自己补的问题，如前置失败、立项同意，写在评论里）。「按建议放行」是一个可复用的「待人回答 → 就绪」按钮（`PrepReady.tsx` 的 `ReadyButton`，其他页面放行待人回答的工单也用它，拒绝说明一致）。前置工单停下来等人（parked）时，列表行标「前置被搁置」，详情写明是哪张前置工单，它恢复并完成前这张工单不会执行。建票时选「由分析建议」的工单，详情的「工作流」写「待分析建议」或「分析建议 X，待确认」；待人回答时框里多一个「工作流」下拉，默认选中分析建议的车道（写「（分析建议）」），也可改选内置、已安装或本地的其他工作流，按钮是「绑定工作流并放行」，车道与放行在同一次写入里完成。主机拒绝时说明原因：不是报告人、维护者或管理员时写「只有工单的报告人、项目维护者或管理员能做这一步」，工单状态已被别人改过时写「工单的状态已经变了」，都注明什么都没有改。

工单页的「工单状态」是带复选框的多选下拉（`CheckboxSelect.tsx`）：选项是「运行中」「排队中」「已暂停」「已阻塞」「已完成」「失败」「已取消」，上方另有「全部」「进行中」两个快捷项；默认全部。收起时按钮写「状态」（全部，即未筛选）、「进行中」（正好是五个未结束的状态）、单个状态名或「N 项」；至少保留一个状态（最后一个勾选项和当前生效的快捷项不可点）。键盘：按钮上 Enter／空格／↓ 打开并聚焦第一个可改的复选框，↑／↓ 移动，空格勾选，Esc 关闭并回到按钮；点外面或焦点移出也关闭。所选状态在主机上读成一份分页列表（每页 50 条，按创建时间从新到旧，即 AIHub 摘要列表的顺序）：全部是 `status=all`，正好未结束的四个 AIHub 状态是 `status=active`，其他组合把所需的 AIHub 状态用逗号连起来（如「运行中」+「已完成」是 `status=running,wrapped`），由主机像 `active` 一样把各状态列表合并成一个顺序翻页。主机用新版 pf 的 `pf queue --summary --limit 50 [--after <cursor>]` 读取（不带正文，详情点开时再用 `pf file show` 读）；旧版 pf 或旧版 AIHub 不支持摘要或分页时，页面显示原因（如「本机 pf 版本过旧……」「AIHub 版本过旧……」），不会退回读取全量。团队消息或右栏链到的工单不在已读到的页里（例如已结束）时，页面按编号或 `项目#编号` 单独读取并打开它。

工单行标题前标出类型（「普通」即 develop 工作流，不标）：有子工单（摘要行的 `child_count`，需 AIHub 带 polyforge#286 的子票计数）或工作流为 epic 的是「Epic」，没有工作流的是「登记」（只作记录，不执行），integrate、release、micro 分别是「集成」「发布」「微改」，其他工作流（工作空间自定义的）标工作流名。「类型」下拉按类型筛选已读到的页，和搜索一样：列表末尾仍在视野里时继续读下一页，直到列表填满或「已全部加载」。AIHub 的列表只能按一个工作流精确筛选，选不出「登记」（无工作流）和「Epic」（有子工单），所以不交给主机筛选。

「执行步骤」按主机读到的情况说明，不再一律显示「无法读取执行步骤」：还没有开始执行、登记工单不执行、由其他机器执行（本机看不到步骤）、已取消或已结束而本机没有执行记录、执行它的机器暂时没有回应（如 CORE-504）都是灰字说明；真正读取失败时显示「无法读取工单运行状态。」、主机给出的原因和「复制详情」，并可「重试」。工单页和记忆页没有「返回会话」按钮，由左侧栏的会话离开；进入工单页时焦点在页面上，按 Tab 到「工单」「任务」分段。这一排分段就是页面的标题行（UI-COPY）：「建工单」在它的右端，没有「工单队列」大标题和说明行（说明挪到空列表里：「暂无工单」下面一行「这里显示工单的进度与交付。」，任务同理），读屏用的 h1「工单」／「任务」视觉上隐藏。「执行步骤」区块的刷新按钮只写「刷新」（可访问名「刷新执行步骤」），认不出答复目标时的提示也说「请点「执行步骤」旁的「刷新」」；所选步骤的小标题只写「进度」（区域的可访问名仍是「<步骤>进度」），步骤记录的头上只在状态和标题处显示的不同时（别的步骤，或状态不一致）才写状态。读取失败时，「无法读取工单」「无法读取任务」「无法读取运行工单」下面多一行主机给出的原因（`reason`：哪个 AIHub·项目，pf 的错误码与说明、超时或无法解析的输出），旁边的「复制详情」复制这一行和主机的详情（`detail`：每次失败的 pf 命令、退出码和输出末尾，凭据已遮盖）。主机读取工单队列和任务列表最多等 65 秒，运行态读取 `cards` 和 `tasks` 相应地最多等 100 秒。

工单页可以建工单（电脑上另有「在会话里建」，见下）：「标题」和「目标」必填，「工作流」默认「不执行，只登记」：这时按钮是「登记」（只登记，不执行），选了工作流按钮是「加入队列」；第二项「由分析建议」不带车道建票、请分析按各工作流声明的适用范围建议一个（按钮「建票并分析」，请求带 `suggest: true`），人一键确认后才绑定。工作流的候选来自 `GET /api/lanes?workspace=…&project=…`，先列工厂车道，再列本工作空间车道；本地同名副本优先，尚未安装的注册表车道不在候选中；两样都没有时提示到「工作流」页新建一条，或在工作空间的 `.polyforge/workflows/` 里加一条；读不到时只能登记，可「重新读取工作流」。`POST /api/polyforge/work-items` 只调用一次 `pf file create`（标题作 `--goal`，目标经 stdin 作正文，工作流作 `--bundle`），不调用 `pf submit`，新工单不会自动提交执行。「建工单」对话框底部在「登记／加入队列」旁有「在会话里建」（手机上没有，只用表单建）：选了「AIHub · 项目」就能点，不必先填标题和目标。点下时重读主机的工作空间（`GET /api/workspaces`），找出绑定了这个 AIHub·项目、没有停用的工作空间：一个都没有时对话框里提示「项目 X 还没有绑定到这台主机的工作空间，请先在「设置 › 工作空间」里绑定，再在会话里建。」，不开会话；一个时直接在那里用默认 Harness 新开会话（与侧栏「＋」同一条路径）；多个时在对话框里列出工作空间名让用户选。新会话的输入框预先填好开场话（「我要在项目 X（AIHub Y）下建一张工单。请按 polyforge 技能的建票流程，先问清楚范围和验收，再用 pf file create 建票；建好后给出票号（X#编号）。」，空一行后是「想做的事：」和表单里已填的标题、目标），光标在末尾，由用户补充后发送；会话建好票后，回复里的 `X#编号` 可点，工单页再打开时重读列表，新票就在其中。
