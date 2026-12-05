# Polyforge Client v0.3.0

Electron 安装包提供窗口和启动页：启动页列出本机（内置 Kiri 的 Mac 包）和已保存的远程主机，也可「连接已有主机」，详见下文「远程主机」。主机在 `/app/` 提供 React 界面，界面和 Pi Web 的 API 共用同一个源（HTTPS 或普通 HTTP）。主机更新界面后，在 Electron 内按 `⌘R`（Linux 按 `Ctrl+R`）刷新即可。

界面状态（主题、使用偏好、窗格与标签、侧栏宽度与开合、侧栏会话过滤、文件树展开、文件标签、数据视图的工作空间，AIHub 页所选的 AIHub、子页和视角，以及内置 AIHub 隔离区里已读的条目）保存在主机的 `/api/client-state`，登录后载入，改动后自动保存；浏览器存储不保存这些状态，所以 Mac 版的内存会话在应用重启后也能恢复。登录前界面使用默认值。

主题默认「跟随系统」（按系统的浅色／深色并随之切换），设置 → 界面 → 外观可改为浅色、雾青或深色。雾青是 Pi Web 的同名配色（`style.css` 的 `[data-theme='mist']`），属浅色方案：`color-scheme`、图表与代码配色、浏览器状态栏颜色都按浅色处理。顶栏的主题按钮在浅色系与深色之间切换当前显示的主题并保存为该选择：浅色或雾青下切到深色，深色下切回上次显示或在设置里选过的浅色系主题（记在主机保存的界面状态 `lightTheme` 里，重新载入后仍有效；从没有过时为浅色），所以雾青 → 深色 → 雾青。Mac 应用的窗口底色和安卓应用的系统栏（状态栏、导航栏背后的颜色）也跟着雾青变，系统栏图标深浅按底色对比度选；dev.30 之前的应用仍把雾青按浅色显示，iPhone 应用的系统栏也按浅色。界面框架（侧栏、顶栏、标签、按钮、菜单、设置导航、弹窗头尾）不参与文字选择，`⌘A`／`Ctrl+A` 只选中消息、代码、工具输出、预览和记忆、工单正文；按钮与菜单项用默认箭头光标，只有链接显示手形。新 Mac 应用在 preload 提供 `window.polyforgeClient.windowChrome = { titleBar: 'inset', trafficLights: { width } }` 时，界面在 `<html>` 上标 `data-titlebar="inset"`：顶栏可拖动窗口（其中的控件和弹层仍可点击），窗口左上角为红绿灯留出 `width` 宽的空位（全屏时红绿灯隐藏，空位随之取消，按 `onFullScreenChange` 跟随）；旧应用与浏览器没有这个字段，界面不变。Mac 应用提供 `setThemeSource` 时，界面在载入已保存的主题后及每次更改时把主题选择（system／light／dark，雾青按 light）连同所选配色的 `--canvas` 底色（跟随系统时不带）告诉它，用于窗口底色与下次启动（下次启动的首帧只按浅色／深色，页面载入后换成该底色）。新 Mac 应用另在每个主机页面的主框架提供 `window.polyforgeClient.workstations`（主机列表、切换、添加、重新登录，见「远程主机」）；没有它时（旧应用、浏览器）界面只显示当前主机。

## 构建与验证

```sh
npm ci --include=dev
npm exec -- playwright install chromium --only-shell
npm test
npm run build:web
npm run package:linux
xvfb-run -a npm run test:desktop
```

在仓库里，`client/` 是根 `package.json` 的 npm workspace：`npm ci` 按仓库根的 `package-lock.json` 把依赖装进根 `node_modules`，仓库根的 `npm run typecheck`、`npm run test:unit` 等同时覆盖 client 和 service。

`npm test` 包含类型检查、协议单元测试和 Playwright 同源测试。`test/mac-dmg.test.ts` 在 Linux 上设了 `PF_DMG_TOOLS`（见下文「macOS Apple Silicon」）才真正生成并读回 DMG，没设时跳过这两项。`npm run build:web` 生成工作站发布目录 `out/web/`。`npm run package:linux` 在 `release/` 生成 `polyforge-client_0.3.0_amd64.deb`。桌面冒烟测试需要 OpenSSL、GTK 及 Electron 运行库，使用本地 HTTPS 测试服务验证桌面加载和刷新。`out/web/` 由 Bundle 打包器放进工作站 Bundle 的 `web/`（见 [Bundle 说明](../workstation/bundle/README.md)），工作站安装见 [安装说明](../workstation/README.md)。真机（Mac、Android、iPhone）怎么收包、安装、逐项检查和回传诊断，见 [真机测试](../TESTING-real-devices.md)。

应用图标的唯一来源是 `../brand/` 的两张母版（owner 2026-12-04：`icon-master.svg`，32 px 及以下用只有竖线和圆环的 `icon-small.svg`）。Mac 的 `assets/icon.icns`、Linux 的 `assets/linux/`、主机页面的 `src/renderer/pwa/`（清单图标、apple-touch、标签页图标）、Mac 启动页的内联图标，以及 Android、iPhone 和主页的图标，都由 `../brand/generate.mjs` 生成（仓库根运行 `env -u NODE_ENV node apps/brand/generate.mjs`，只用已装的 Playwright Chromium），生成物随提交；改图标只改母版、重跑脚本。侧栏品牌处的 25 px 图标引用 `apps/client` 内的生成副本 `src/renderer/pwa/favicon.svg`（与 `icon-small.svg` 逐字节相同；不跨目录引用 `../brand/`，发布的桌面冒烟只复制 `apps/client` 构建）。`test/brand-icon.test.ts` 核对文本类生成物与母版一致。

### Playwright 并行

`npm run test:browser` 默认多个 worker 并行（dev.31 起）。spec 会改 fixture 服务器的状态（`/__fixture/reset`、`/__fixture/emit` 等），所以每个 worker 独占一路：第 i 路有自己的 fixture 服务器，端口是基准端口加 20·i（基准端口为 `CLIENT_FIXTURE_PORT`，默认 31866）；spec 自己起的服务（pwa-host +1、connection-offline +7、session-reply-replay +8、engine-down +11、debug-pool +13、pool-hint +14 与 +15）都落在本路的 20 个端口之内；`test/playwright-slots.test.ts`（test:unit）检查每个这样的偏移都小于 20，越界就红。worker 里的 `CLIENT_FIXTURE_PORT` 就是本路端口。

- worker 数取 `CLIENT_BROWSER_WORKERS`；不设时取本机空闲核数（核数减 1 分钟负载）的四分之一，限在 1–6。fixture 服务器按这个数启动，所以命令行的 `--workers` 只能调小；要串行跑，设 `CLIENT_BROWSER_WORKERS=1`。
- 渲染层只由第 0 路的服务器构建一次（`.cache/browser-fixture-<基准端口>/`），其余各路服务同一份文件。
- 一份 `mobile-*.spec.ts` 会在三个手机项目里同时跑；spec 写固定目录（例如 Vite 的依赖缓存）时，目录名要带上本路序号（`testInfo.parallelIndex`，或 `TEST_PARALLEL_INDEX`）。

### 失败证据

测试失败时，证据统一放在固定位置，不必为了看现场再重跑一次。测试通过时这些文件都不保留。

| 测试 | 位置 | 内容 |
|---|---|---|
| Playwright（`npm run test:browser`） | `--output` 指定的目录（默认 `test-results/`）下每个失败测试一个子目录；同一目录下的 `failure-index.json` 汇总所有失败测试，运行结束时 stderr 打印 `Failure evidence (N): <路径>` | `trace.zip`（`npx playwright show-trace <目录>/trace.zip`，含每一步操作、DOM 快照、网络和控制台）、`test-failed-*.png`、`video.webm`、`error-context.md`（页面的无障碍树）、`console.log`（该测试所有浏览器上下文的控制台消息和 page error，从 trace 中提取）、`fixture-server.log`（测试运行期间它所在那一路 fixture 服务器收到的请求） |
| `test:desktop`、`test:local`（两个本机冒烟）、`test:e2e:workstation` | `<CLIENT_SESSION_SCRATCH，默认 .cache>/evidence/<冒烟名>/`，冒烟名为 `desktop-smoke`、`local-workstation-smoke`、`local-workstation-update-smoke`、`workstation-e2e`；设置 `CLIENT_SMOKE_EVIDENCE` 时直接用这个目录。每次运行先清空该目录；失败时 stderr 打印 `FAIL evidence: <目录>` | `failure.txt`（错误和堆栈）、`log.txt`（被监视页面的控制台消息、page error、Electron 主进程 stdout/stderr，以及 workstation-e2e 中 station 服务的输出）、每个仍打开的页面一张 `<标签>-N.png`、`index.json`（页面地址、截图文件名和该页的启动标记） |
| 发布工具包的 UI 冒烟（R 的 `lib/smoke/ui-check.mjs`，由 `precheck.sh --ui-host` 运行） | 截图目录下的 `evidence/ui-check/`（截图目录是 precheck 工作目录下的 `ui-check/`） | 同上。脚本从被测版本的 `client/test/` 导入 `smoke-evidence.mjs` 和 `boot-marker.mjs` |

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
- 测试端读取：`test/boot-marker.mjs`（`readBoot`、`waitForBoot`、`expectBooted`），`local-workstation-smoke.mjs`、`workstation-e2e.mjs` 和 R 的 UI 冒烟都调用了 `expectBooted`。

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

主脚本只含首屏：会话界面、输入框、会话列表，以及随它一起挂载的工单栏、团队消息和终端栏的框架。设置（导航和各页）、工单页、记忆、工作流、AIHub 大盘、数据迁移、文件栏、添加远程主机、调试面板和终端的 xterm 各自是一个分块，第一次打开时才下载（`src/renderer/lazy-view.tsx`）。

- 下载超过 200 ms 时，原位置显示「正在加载…」；设置显示它自己的对话框框架（位置、大小、标题和 ×）。占位的可访问名称与视图本身不同（例如「设置（正在加载）」），按名称找到的总是视图本身。
- 下载失败（断网，或主机已更新、旧分块 404）时，原位置显示「无法加载…」和「重新加载」。浏览器在同一个页面里不会再次请求失败过的模块，所以只能重新加载页面。这类失败不会触发启动标记的 fatal。
- 分块的样式不单独成文件：`scripts/vite-lazy-styles.mjs` 把导入方里的 `import './lazy-styles.ts?of=<视图>'` 换成该视图用到的 CSS，按原先静态导入的位置留在页面唯一的样式表里，层叠顺序不变。新增按需加载的视图时，在导入方原来 import 它的位置写这一行。
- 分块和主脚本一样放在 `assets/` 下、按内容哈希命名，主机的静态服务同样压缩并长期缓存；service worker 安装时只预缓存首屏文件，分块在第一次使用时缓存。
- 测试：`test/lazy-views.spec.ts`（桌面：每个入口、占位、404、文件栏焦点、Mac 应用的添加远程主机）和 `test/mobile-lazy-views.spec.ts`（手机三档）。

### macOS Apple Silicon（macOS 13+）

在 `client/` 用 Node.js 22.12+ 构建本地测试 ZIP。在 Mac 上执行 `npm ci --include=dev` 和 `npm run package:mac`。打包脚本在 `.cache/` 中生成 ARM64 bundle，完成 ad-hoc 签名后再归档，输出 `release/polyforge-client_0.3.0_mac_arm64-adhoc.zip` 和对应的 blockmap，以及同一个 bundle 的 `release/polyforge-client_0.3.0_mac_arm64-adhoc.dmg` 和 `….dmg.sha256`（`sha256sum` 格式）。DMG 给浏览器下载用：卷名 Polyforge，里面是 `Polyforge.app` 和指向 `/Applications` 的链接，打开后把应用拖进「应用程序」；没有 `.DS_Store`（窗口大小、图标位置、背景图），Finder 按默认视图显示。zip 继续给 `install-mac.sh` 和应用内更新用。DMG 本身不签名，也不改变 Gatekeeper：ad-hoc 签名的应用从 DMG 拖装后，首次打开的拦截与 zip 版相同。打包最后把 zip 和 DMG 各自解开，与签名后的 bundle 逐项比对路径、权限、符号链接和内容，不一致就失败（`scripts/mac-dmg.mjs`）。macOS 上 DMG 由 `hdiutil` 生成（UDZO）。任一输出已存在时打包会退出。需要重建时，请使用单独的构建副本。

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

- 本包的版本是 `Resources/kiri/release.json` 的 `version`（`src/main/channel.ts` `appRelease`；dev.31 起应用不带主机镜像，版本不再取自镜像的 base.json）；没有它的包（Linux、Intel Mac、未打进本机的包）没有这个菜单项。
- 读分发频道的上线指针 `https://dl.polyforge.silgrid.ai/channels/dev/mac/manifest.json`（主进程 `net.fetch`，走系统代理，15 s，最多读 64 KiB），先用内置公钥验签（`channel.ts` 的 `CHANNEL`：key id `dev-1a312310322d2bf5`，即 `https://dl.polyforge.silgrid.ai/keys/dev.pem`；规则同 `workstation/channel/envelope.mjs`），再要求 `kind=mac-app`、`channel=dev`、`arch=arm64`。验签不过、取不到、或不是本机架构：「无法检查 Polyforge 更新。请检查网络后重试。」
- 不比本包新：「已是最新版本（X）」。更新：原生对话框「Polyforge X 可以安装了」，写明当前版本和主页的安装命令 `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh`（应用不在 `/Applications` 时加 `PF_APP_DIR='<所在目录>'`）。按钮：「在终端中安装」（写一个 0700 的 `.command` 文件交给「终端」打开，运行同一条命令，结束后等回车再关窗口；`install-mac.sh` 自己再验一次签名、下载、核对、退出 Polyforge 并替换）、「复制安装命令」、「打开主页」、「稍后」。检查进行中菜单项显示「正在检查更新…」并禁用。

#### 打包内置 Kiri 的本机工作站（macOS 14+）

应用只带本机的启动脚本和 Kiri 运行时，**不带主机镜像**（MACSPLIT，dev.31，owner 2026-12-03）：把 `PF_APP_RELEASE` 设为本包的发布版本（写进 `Resources/kiri/release.json` 的 `version`，见上文「检查更新…」与下文「新建 Docker 主机」；同一文件的 `minBaseLevel` 是应用要求的最低 base level，取自 `src/main/kiri-pin.mjs` 的 `MIN_BASE_LEVEL`），把 `PF_KIRI_RUNTIME_ARCHIVE` 指向 Kiri 官方 `Kiri-0.3.0-arm64.tar.gz`（两者一起给，否则包里没有本机），然后运行 `npm run package:mac`。`Resources/kiri` 里是 `start.mjs`、`runtime.json`、Kiri 归档和 `release.json`。脚本校验 Kiri 归档的固定 SHA-256，保留其上游签名，并输出一个 `polyforge-client_0.3.0_mac_arm64-kiri-bundled-adhoc.zip`。Linux 构建时同样需要设置 `RCODESIGN`。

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
- 对话框的 ×、Esc 和「取消」随时都能点，操作进行中也一样（owner 2026-12-03）。只读的操作随对话框一起中止：「主机设置」和登录过期提示里的登录（请求中止，页面不留连接；若关闭前主机已接受密码，浏览器仍留着登录 Cookie，刷新页面会自动登录）、发布审阅和删除工作流确认框读取的预览、删除工作空间的预检。写操作不中止，也不显示「已取消」：建工单、建群、删群、新建自定义工作流、发布、放弃草稿、删除工作流、添加（含结果页的「重试初始化」）、重命名、删除或停用工作空间、保存或删除子代理类型、删除连接等关闭后在后台做完，结束时用右下角提示说明结果（成功，或主机给的原因；建工单、建群结果未知时提示核对列表），不打断期间打开的对话框和所选内容（后台添加的工作空间列进侧栏，但不展开它的分组）；原本就显示在页面上的结果（列表刷新、页内提示）照常显示。二次确认框（`ConfirmDialog`）同样随时可关。「添加远程主机」的规则见「经 SSH 安装」；「导入 v0.2」对话框暂不按此规则（上传只能用它自己的「取消上传」）。
- 侧栏按工作空间分组。「工作空间」按登记顺序列出主机根目录下登记的目录，显示名称和 AIHub·项目（未配置时为「未配置项目」）；组内「+」在该目录新建会话；菜单的「重命名」「配置项目」「重新初始化」「停用」都打开 设置 › 工作空间 里这个工作空间的对应行（名称框、项目绑定、「维护」节、「启用」开关，dev.30 Q6），菜单本身不写任何东西；停用只改主机登记表，pf 映射和目录都保留，停用后它和它的会话从侧栏和各个选择器里隐藏，出现在设置列表的「已停用」里，用同一个开关重新启用。「普通对话」是在主机根目录运行的会话。「工作空间」与「普通对话」是同一级标题（12px、700、muted 色），各带折叠箭头：「工作空间」一次收起或展开全部工作空间组，与「普通对话」的折叠互不影响；两者的折叠状态随当前连接保留（换主机时恢复展开），筛选时照常列出匹配的会话，打开或新建其中的会话会重新展开。工作空间删除后，它的会话列在「已删除的工作空间」下（按工作空间名分组）：只读，可查看、复制消息，或「另起新会话继续」（在普通对话新建会话，草稿带上原会话的要点），也可逐个删除（行尾的删除按钮，确认框和删除与会话「⋯」里的「删除」相同）。其余会话按目录列在「未初始化目录」；目录是主机根目录下的一级文件夹时可「添加为工作空间」（对话框停在「选择已有文件夹」并选中它），更深的目录没有这个按钮。「工作空间」标题旁的「+」打开「添加工作空间」：工作空间就是主机根目录下的一级文件夹。分段选择「新建文件夹」（输入「名称」，输入时即校验：不能以 `.` 开头，不含斜杠、反斜杠、引号或控制字符，最多 64 个字符，与已有文件夹重名时不分大小写）或「选择已有文件夹」（列出未添加的一级文件夹，不含隐藏文件夹；主机无写权限的、内含工作空间或已映射目录的灰显并写明原因；选中后「名称」只读显示文件夹名）。可勾选「关联 AIHub 项目」：每个可写的 AIHub 的项目列成 `AIHub.项目` 复选框，已绑定在别的工作空间的项目注明「已绑定到工作空间 X」（同一个 AIHub 里一个项目只能绑定一个目录，勾选后添加会被拒绝并写明「项目 X 已绑定到工作空间 Y」，什么都不登记），读不到项目列表时提示添加后到「设置 › 工作空间」里填写。底部一行「主机位置」：Linux 主机显示安装时的工作空间目录下的路径，Mac 本机显示容器内的 `/workspace/…`，后面另有「在访达中显示」（访达打不开时提示确认本机正在运行）。按「添加」后主机先校验全部条件（名称、文件夹、嵌套、每个 AIHub 可写且项目可读），不通过时原样显示原因、什么都不改；通过后建文件夹（新建时）、登记、写入项目映射并运行 pf init。结果页列出每次 pf init（失败时可重试，pf 原文折叠在「详情」中）和未能关联项目的 AIHub。新建会话只能在工作空间或普通对话：侧栏组内「+」、普通对话「+」和窗格的「新建会话」直接打开新标签（窗格按当前会话的工作空间，否则普通对话），默认 Pi。首条消息发出前可在输入框的 Harness 菜单改用另一 Harness：界面在同一目录新建该 Harness 的会话，原位替换标签并带走草稿，再删除被换下的空会话（`DELETE /api/sessions/<id>`，主机只删没有消息、未运行的会话；这是它唯一的用途）；删除失败不影响新会话，只以提示告知，被换下的会话仍列在侧栏。路由见 [主机服务说明](../workstation/service/README.md) 的 Workspaces 段。
- 主机服务本身的失败都带 JSON 原因；没有原因的 502/503/504 来自主机前面的代理（Caddy、tailscale serve），和连接被拒或中断一样，界面写「主机服务暂时连不上（HTTP n，网络波动或主机正在重启），请稍后重试。」或「主机无响应…」，不当作主机的结论。侧栏读工作空间遇到这类失败时保留上次的列表，按 1、2、4 秒自动重读三次，仍失败才显示原因和「重试」（「设置 → 工作空间」用同一份读取）。会话列表每 5 秒的读取一旦成功，就清掉之前刷新失败留下的提示。
- 侧栏的会话行仿 pi-web 的会话列表：标题下一行是最新消息的时间（相对时间：一分钟内「刚刚」，其后按分钟、小时、天，如「5分钟前」「45天前」；悬停显示精确时间）和 Harness。标题前的状态位：运行中是转圈，等待答复是琥珀色问号，有未看过的新消息是绿点（主机记录每个会话看到哪条消息为止，`seenAt`；会话在窗格里显示即算看过，换窗口、刷新都一致，浏览器不存任何状态）；其余是会话图标。侧栏每 5 秒（页面可见时）读一次会话列表，别的窗口开始或结束的运行也会显示。悬停行尾出现「⋯」：「重命名」在原位把标题变成输入框（名称全选，Enter 保存，Esc 或焦点离开取消，留空保存则恢复用首条消息命名）；「归档」把会话移出各分组，列表底部出现「已归档 N」，点开在原位列出已归档的会话（按工作空间、普通对话分组），可打开只读查看或「恢复」放回原分组，「返回」回到会话列表；「删除」弹出确认框，写明会话名和要删除的内容：主机上的全部消息记录和 Harness 自己的会话文件（Pi 的会话 JSONL；Claude Code 是 `~/.claude/projects` 下的会话 JSONL，删除后不能再 `claude --resume`），工作目录里的文件不受影响，删除后无法恢复；会话正在运行时确认框写明会先停止它，确认后主机先停下运行（最多等 10 秒，停不下来就不删并说明原因）再删除。Pi 会话的子代理保留了隔离工作树（worktree）时，确认框按「分支 · 路径」列出它们（`GET /api/sessions/<id>/worktrees`），并给「同时移除这 N 个子代理工作树」勾选项，默认不勾：不勾时工作树留在主机上（之后只能在终端里 `git worktree remove`）；勾选后主机先停下会话、逐个移除工作树（未提交的改动一并删除，分支上有提交时保留分支），再删会话，任一移除被拒则会话不删、提示原因。dev.26 之前的主机不列工作树，确认框照旧。会话运行或等待答复时「归档」不可用，菜单里写明原因（主机同样拒绝）；重命名不受影响。各组（含已归档列表）按最新消息排在前，没有消息的按创建时间。已删除工作空间的只读会话没有「⋯」，用行尾的删除按钮，删除同上。
- 会话列表滚到顶部后继续下拉（触控板、鼠标滚轮或触屏）即刷新：顶部先露出细蓝线与「继续下拉刷新」，刷新时显示「正在刷新…」；会话结束后列表也会自动刷新，主机菜单里没有刷新项。主机一次返回全部会话（接口不分页），所以没有上拉加载。顶栏不再有「刷新会话」和「主机设置」。顶栏主机菜单只列主机，没有认证或编辑连接的项：Mac 应用列出本机和全部远程主机并有「添加远程主机」，浏览器和旧版 Mac 应用只列当前主机（Mac 本机叫「本机」，其余显示主机名和端口）。退出登录在 设置 › 主机 › 此主机 页末的「登录」节，只有浏览器显示「退出此浏览器」（先确认），Mac 应用自动登录每台主机。浏览器未登录或登录过期时从中央「设置主机」或数据页的「登录主机」输入密码；Mac 应用在登录过期时自动请主进程重新登录，失败时中央和数据页的按钮是「重新登录」。没有工作空间时，侧栏只显示「暂无工作空间」。
- 更新分两层（owner 2026-12-03）：左上角品牌下方的版本号是 **Bundle 版本**（可访问名「Bundle 版本 X」），点它打开 Bundle 版本弹层，检查并在线更新 Bundle（容器内更新，不换容器）；**镜像版本**在 设置 › 主机 › 此主机 的「版本」节，见下文「镜像版本」。品牌和设置对话框共用连接时读到的同一份主机设置（打开设置不再另读一次），写入、检查更新和设置里的刷新按钮会更新这份数据；此主机「版本」节里「Bundle 版本」一行的「检查 Bundle 更新」打开的是同一个弹层（标题「Bundle 版本」；与镜像行的「检查镜像更新」分开命名）。弹层出现在按钮下方，打开时立即检查。以下操作都会关闭它：点弹层外任何位置、再点一次按钮、按 Tab 把焦点移出、窗口失焦（如切到别的应用）、按 Esc（焦点回到按钮）。在 Mac 本机窗口里，弹层打开期间顶栏和品牌行暂时不能拖动窗口，所以点在那里也会关闭弹层。弹层居中显示版本号：已是最新时带绿色对勾和「已是最新版本」，有更新时显示「可更新到 X」和「更新到 X」：先在弹层里确认「更新会重启主机服务，页面会重新连接。」（「取消」/「确认更新」）再开始（Mac 版本机进度和结果同菜单更新。远程主机窗口和浏览器里也有「更新」：页面调用主机的 `POST /api/host/update`（只走 HTTP(S)，不经 SSH），由主机自己执行 Bundle 引导程序的 `upgrade`；页面与主机服务同在一个 Bundle 里，接口出错时照常显示失败原因。主机上有终端在运行时（`GET /api/workstation/terminals`，含其他窗口的），先在弹层里提示「有 N 个终端在运行，更新会关闭它们」：「取消」不动终端；「关闭终端并更新」先关闭全部终端（`DELETE` 同一路由），再开始更新。菜单「检查本机更新…」不经过页面，由主进程在确认更新时用本机窗口的登录做同一步：有终端时原生确认框问「有 N 个终端在运行，更新会关闭它们。」，按钮「取消」/「关闭终端并更新」；查不到终端数时照常询问「更新本机到 X？」。主机仍拒绝更新时（例如仍有终端或会话在运行），结果写明原因，不再说「本机版本未变更」）；下方是「查看发布」和默认折叠的「版本回退」。
- 工单、任务、记忆页的筛选条只在列表栏上方，详情栏顶部与筛选条顶部对齐，都是一行、下拉在前、搜索框占余下宽度：工单页依次是「项目」下拉、「类型」下拉、「状态」下拉、搜索框；任务页是「项目」下拉、搜索框；记忆页是「项目」下拉、「类型」下拉、搜索框。「项目」下拉（`ScopePicker.tsx`，弹层单选）按工作空间分组：组头是工作空间名，组内是该空间的 `<AIHub>.<项目>`，工单、任务页每组首项「全部项目」（该工作空间全部）；选另一工作空间的项即同时切换工作空间与项目。收起时按钮显示项目名（同一空间内别的 AIHub 有同名项目时写完整 `AIHub.项目`，别的工作空间有同名项目时加「 · 工作空间」），未筛选时只有一个工作空间写「项目」、多个写「<空间> · 全部项目」；按钮最窄约 6 个字、最宽 220px，以省略号结尾，悬停提示与可访问名是「<空间> · <AIHub.项目>」。类型、状态下拉未筛选时写「类型」「状态」，筛选后显示所选值。列表栏窄到放不下时（按工具栏自身宽度：工单 ≤430px、记忆 ≤370px、任务 ≤310px），搜索框收成放大镜：点击、Tab 聚焦、按「/」或直接输入时展开，空着时 Esc 或失焦收起，有字时保持展开（Esc 先清字）。三页的列表栏同宽（`list-filters.css` 的 `--list-columns`，.68fr／1.42fr）。工单行标题最多两行，其余以省略号收尾，悬停可见完整标题。尚未添加工作空间时，两页显示同一个空状态（图标、「暂无工作空间」），按钮「添加工作空间」直接打开添加对话框。
- 工单、任务、记忆页在两栏宽度下左右各自滚动：页头、筛选条和搜索框不动，左边列表和右边详情各在自己的栏里滚动，换选中项时详情回到顶部；单栏（窄屏或窄窗口）仍整页滚动。工单和记忆列表按页读取（`PagedList.tsx`）：列表滚到底自动读下一页，列表末尾正中是虚线向下箭头（也可点击读取），读取中显示转圈，读完显示「已全部加载」；某页读取失败时箭头处显示原因，点击重试，不会自动重读。搜索只查已读到的行，匹配很少、列表末尾仍在视野内时会继续往下读，直到找到或读完。记忆页的「记忆类型」（全部类型、设计、评审、决策、审计、模块地图、工单总结、经验、事实、方法论、规则）同样只筛已读到的行、末尾在视野内时继续读：一条记忆列在它显示的类型标签下，「经验」是 `experience.*` 但不含显示为「工单总结」的 `experience.wrap`，`doc.*` 中没有专名的（标「文档」）和未知类型只在「全部类型」里。主机的记忆列表（`pf recall`）不按类型读。记忆正文按 Markdown 显示（与会话回复同一个组件，原始 HTML 只作文字）。
- 镜像版本（`src/renderer/settings/SettingsHostImage.tsx`、读取在 `settings/host-image-client.ts`，主机侧 `workstation/service/host-image.ts`）：设置 › 主机 › 此主机 →「版本」节里「镜像版本」一行，显示镜像 `base.json` 的版本、base level 和启动器版本（如「0.3.0-dev.26 · base level 1 · 启动器 v1」；`stage0` 缺省为 1）；dev.22–25 的旧镜像（没有 base.json、老格式 channel.json）显示「旧版镜像（<种子 Bundle 版本>）」，源码运行显示「源码运行（无主机镜像）」。主机早于镜像接口（404）时一行写明原因。读的是 `GET /api/host/image`，检查读 `GET /api/host/image/check`，**都不带查询串**（主机的路由对任何查询串回 400；dev.26 的迁移横幅读 `?for=channel` 因此从未显示，横幅及其主机字段 `channel.legacy` 已删除，旧镜像的迁移入口就是这一行）。这一行的「检查镜像更新」**只查镜像**：镜像不带 Bundle（stage 0 第 2 版起），镜像与 Bundle 分开发布，镜像版本更新本身不需要用户动作，所以「有新镜像可用」只在四种情况出现——旧版镜像（更新即迁移到新频道）、频道里的镜像 base level 更高、启动器（stage 0）版本更新、发布在信封里标了 `security: true`；否则写「镜像已是最新（base level N）」，新的完整发布由 Bundle 更新带来。最新 Bundle 的 `requires.base` 高于本镜像时另起一行写明（新镜像尚未发布时说请稍后再查）。主机连不上新频道时，旧版镜像仍显示「有新镜像可用」并写明原因。
  - Linux 远程主机、Mac 应用里且有添加向导保存的 SSH 目标：「升级镜像」。先确认（三条要点：容器会重启、会话和终端中断；数据保留、失败自动回到上一镜像；容器里自行 apt 安装的软件会丢失；以下细节收在「了解更多」：数据目录里的已安装 Bundle 版本（继续用最新的那个，镜像自带的只有更新时才替换）、AIHub 数据、会话、凭据、`$HOME/.local` 下的 Harness、mise 工具链、Tailscale 登录都保留，在容器里用 apt 等自行安装的软件会丢失），然后主进程（`src/main/remote-install.ts` `startImageUpgrade`）用应用 SSH 密钥登录保存的 SSH 目标、按地址找到该主机的容器，从频道签名的安装包信封（`installer/manifest.json`，`src/main/installer-source.ts` `latestInstallerSource`）取最新安装包，在服务器上下载、`sha256sum -c` 核对后运行 `install-workstation.sh --upgrade --data-dir <该主机的数据目录> --key-stdin`（密钥从容器读出、经 stdin 传入，同保留密钥的重装）。进度三步：下载并核对安装包 → 下载并载入新镜像 → 重启主机并等待健康检查，下方是安装器进度行的中文。完成后提示重新加载页面；退出码 10 写「新镜像没能通过健康检查，安装器已回到上一镜像，主机继续可用」；其他失败写原因（安装包 sha256 不符、下载失败、安装器的句子），「详情」里是安装器最后 20 行（密钥打码），带「复制」。升级是 Mac 主进程的任务，每台主机一个（`src/main/image-upgrade-jobs.ts`，桥成员 `startImageUpgrade` / `imageUpgradeJob` / `dismissImageUpgrade` / `onImageUpgrade`）：关闭设置或重新加载窗口不会中断它；再打开 设置 › 主机 › 此主机，不用重新检查就显示当前进度或结果；运行中再点「升级镜像」接上正在跑的那次（「这台主机的镜像升级已在进行中…」），不会另起一次；结果一直保留到点「知道了」，重新加载窗口后还在，退出应用后丢失（只存在内存里；退出应用会向安装器发 Ctrl-C）。升级运行中退出应用（⌘Q、菜单、关机）先弹原生确认「镜像升级进行中，退出会中断升级」，默认按钮「继续升级」，选「仍然退出」才退出（`imageUpgradeQuitGate`，在其他退出处理之前）。主机重启、页面断开连接期间，进度照常显示。保存的是非回环地址上的 HTTP 主机时，安装器会把它改成同主机、同端口的 HTTPS，任务随后自动跟上（见下文「远程主机自动改用 HTTPS」），结果下方写「主机已改用 HTTPS：应用已经 SSH 取回它的证书，保存的地址改为 …」，跟不上时写原因和「直接连接」的办法。
  - 没有 SSH 目标（手动添加的主机）、旧版 Mac 应用（没有 `upgradeImage`）或浏览器：显示一条可复制的命令（下载、`sha256sum -c`、解包、`./install-workstation.sh --upgrade --data-dir … --key-stdin`，运行时提示输入密钥）；主机说不出数据目录时用占位 `'<安装时的数据目录>'` 并提示替换。当前页面是非回环地址上的 `http://` 时，命令下方提示升级后改用 HTTPS 的新地址，以及在应用里经 SSH 连接一次即可跟上。
  - Mac 本机（dev.31 起，MACSPLIT）：镜像不随应用，来自频道的 `base/arm64`，这一行和远程主机一样有「检查镜像更新」（主机侧 `host-image.ts` 在 Mac 上读频道签名的 `base/arm64/manifest.json`：`level`、`stage0`、`security`）。有新镜像时显示「升级镜像」：先确认（同上三条；「了解更多」写从分发频道下载主机镜像 X（arm64）、按签名清单核对 sha256 后载入本机的 Kiri 再重启本机，以及保留的数据），然后经本机桥 `upgradeImage`（`UPGRADE_LOCAL_IMAGE`，只有本机自己的页面能调；它是 Mac 应用的 IPC，不是主机或 AIHub 的路由，step agent 访问不到）交给主进程（`src/main/local-workstation.ts` `upgradeImage`）：读频道指针 → 分段下载（显示「正在下载主机镜像 X：已下 / 总共 MB」，断了从已下载处接着下）→ 核对大小与 sha256（不符就丢弃、不用）→ 换成本机存的镜像 → 停本机 → 用新镜像经 `start.mjs` 试运行（没通过健康检查就回到上一镜像）。步骤和结果走本机更新同一条通道（页面顶部进度条、结果提示；重启后页面自动重新登录并刷新）：成功「本机镜像已升级到 X，本机已重启。」，回退「新镜像没能通过健康检查，已回到上一镜像…」，已是同一镜像「本机镜像已是最新。」。确认后这一行写「正在升级本机镜像，进度显示在页面顶部…」。dev.30 及更早的 Mac 应用（本机桥没有 `upgradeImage`，镜像随应用）仍是原样：没有检查按钮，行下写「随 Polyforge 应用更新，用菜单「检查更新…」。」。本机桥 `checkAppUpdate` 仍在（页面不调用）。浏览器打开 Mac 主机且有新镜像时，提示在这台 Mac 的 Polyforge 应用里 设置 › 主机 › 此主机 点「升级镜像」（旧版应用先用菜单更新应用）。
  - Bundle 版本弹层里，新 Bundle 需要更高 base level（`blocked: 'base-required'`）时写「有新版本 X，需要先更新镜像」，没有「更新」，按钮「前往镜像设置」打开 设置 → 主机 → 此主机 并把焦点放到「镜像版本」的「检查镜像更新」。
- 版本弹层遇到 M 的 stage 1 拒绝最新版本时（`/api/settings/components` 的 `blocked`）：`base-required` 见上文「需要先更新镜像」；其他码写「有新版本 X，暂时不能在应用内更新」和主机给的 `blockedMessage`，没有「更新」按钮。设置 → AIHub → 连接：老启动器（dev.22–24 镜像）的主机回答 `supported:false, reason:'launcher-outdated'`，页面写明「主机镜像太旧，不支持内置 AIHub。请先更新主机镜像：…」，不提供启动。stage 0/1 新增的原因码（`base-required`、`transition-pending`、`release-*`、`trial-*`、`state-write-failed` 等）在 `src/shared/bundle-update-reasons.ts` 都有中文句子。
- 在本机页面里更新本机时，工具栏下方显示当前阶段和细进度条。结束后用提示告知结果：回退或失败用错误样式，已取消只清掉进度。页面被更新刷新后，会补显一次结果。远程主机页面和浏览器里更新主机（`src/renderer/host-update.ts`）也一样（Mac 应用菜单「检查主机更新…」对远程主机打开品牌的版本弹层，走同一流程）：依次显示开始、下载并验证、切换、等待主机服务重启；服务重启后页面重新连接，按结果刷新到新版本（回退也刷新），刷新后补显一次结果；主机未更新时弹层写明原因，登录失效时刷新后按平常方式重新登录。两个版本弹层共用这一次更新，另一个页面发起的更新在打开弹层时也会显示。旧版 Mac 应用的本机页面仍没有这项显示。
- 设置 → 界面（`settings/SettingsInterface.tsx`，值都存在主机的界面状态里，各节标「此主机」）：外观分「主题」「字号」（界面字号、对话字号）「布局」（会话宽度、窗格最小宽度、紧凑列表）；使用偏好分「对话」（发送快捷键）「侧栏」和「入门」；终端只有「终端面板」一节。不超过 4 个短选项的用分段按钮，字号和宽度都是滑块（带 ↺，停 300ms 才写），长列表（终端字体）用下拉。「入门」把开第一个会话的三步各画成一行（已完成的标「已完成」）：「添加或切换主机」「管理连接」在设置里跳到 主机 → 此主机 和 Harness，「新建会话」关闭设置并新开会话（连接主机前不可用并写明原因）；没有单独的引导对话框。
- 设置 → 界面 → 使用偏好 → 侧栏：「隐藏规则」每行一个关键词（Shift+Enter 换行，Enter 保存），会话名称或首条消息包含它（不区分大小写）即不列出；「显示已过滤的会话」仍列出它们；「只显示最近 N 天」按会话最近活动时间（主机报告的 `modified`；未报告的会话不隐藏；默认 15，0 为全部，范围 0–365，超出范围不保存并在原地提示）。打开、运行中或等待答复的会话始终列出，侧栏底部显示被隐藏的数量。
- 设置 › 主机 › Git 身份（`src/renderer/settings/SettingsGitIdentity.tsx`、读取在 `settings/git-identity-client.ts`，主机侧 `workstation/service/git-identity.ts`）：这台主机上的提交署谁的名字（工单里的提交、封存推送、终端里的 git）。「默认身份」改名字和邮箱（`~/.gitconfig` 的 `user.name`/`user.email`），Enter 保存；「按远程地址」每条规则一张卡片：远程地址写「主机」或「主机/组织」（如 `github.com/GMISWE`，粘贴 https、ssh 或 `git@主机:组织` 地址也行），名字可空（用默认名字），邮箱必填，原地编辑、Enter 保存，「删除规则」先确认；「手工配置」只读列出 `~/.gitconfig` 里手写的 include 条目（条件、文件、身份），此页不改它们，与它们重复的规则会被拒绝。没有默认身份时页顶提示提交会失败；git 低于 2.36 且有按远程地址的条目时提示规则不生效。`pf doctor` 的 `git identity` 行查同样的事。
- 设置 › 主机 › 开发环境 › 容器引擎（`src/renderer/settings/SettingsContainers.tsx`，主机侧 `workstation/service/host-containers.ts`，dev.31）：工具链下面一节，一个开关「开启容器引擎」打开或关闭这台主机里的 Kiri。第一次打开时主机下载 Kiri 的安装包并按钉住的 sha256 校验，节里显示步骤（下载有进度条，校验、解压、检查）和「取消」，装好后由启动器启动，状态徽标依次是「正在安装」「正在启动」「运行中 <版本>」；运行时列出 `docker` 的位置（`~/.local/bin/docker`）和引擎套接字 `/var/run/docker.sock`，终端和 agent 直接用 `docker`、`docker buildx`。关闭时引擎和它的容器停止，镜像与数据留在主机上。开关点下即显示新位置，主机拒绝时回到原位并在节里写原因。主机不能运行引擎时徽标「不可用」、开关不可点，下面一行写原因（镜像太旧：先更新主机镜像；主机容器没有以特权方式启动：Linux 重新运行安装器、Mac 更新应用后重启本机）；出错时写原因，引擎日志收在「详情」，开关仍开着时有「重试」。安装或启动期间每 1.5 秒读一次 `GET /api/host/containers`。主机没有这个接口（404，早于 dev.31）时不显示这一节。Mac 本机从 dev.31 起以 `--privileged --user 0:0`、`PF_STATION_USER=1000:1000`（镜像自己的 `node`）启动（`workstation/kiri/start.mjs`），更新应用后本机就能开引擎；Linux 远程主机要经重装或「升级镜像」重建容器后才是特权的。测试：`test/settings-containers.spec.ts`（照路由形状的脚本应答）。
- 内置 AIHub 的「危险操作」（dev.31，`settings/SettingsAihub.tsx`）：设置 › AIHub › 连接 选中「内置 AIHub」，详情页末尾三行，各在有东西可做时出现：「从快照恢复…」（至少一份快照；确认框列出快照、默认选最新，当前数据挪进隔离区，不要求输入）、「删除数据…」（有管理员时；项目、工单、记忆和快照挪进隔离区，之后是同一管理员的空 AIHub，原来运行就在空库上重启、停着就继续停）、「清空隔离区…」（有条目时，说明带份数和 `quarantineBytes`；永久删除，请求只带打开对话框时列出的条目）。删除和清空要输入页面显示的主机名后红色确认键才可用（防误触，不是安全措施）。经 `POST /api/host/aihub` 的 `restore`/`delete`/`purge`，超过 20 s 时主机答 202、徽标显示「正在恢复/删除/清空」并轮询。隔离区那一行只在最新条目和界面状态 `aihubQuarantineSeen`（`/api/client-state`，按主机记住）不同时显示，带「知道了」「清理…」；自己做的恢复和删除成功后自动记为已读。完整性故障（含非正常停止后的检查查出损坏）时，原因句下直接给「从快照恢复…」，没有快照时给「删除数据…」并说明可按主机文档手工抢救；检查进行中显示「上次没有正常停止，正在检查数据库」，检查超时只是一行提示。新原因码（`aihub-snapshot-newer`、`aihub-restore-failed`、`aihub-key-rejected`、`aihub-identity-mismatch`、`aihub-quarantine-invalid`、`aihub-check-timeout`）的句子在 `src/shared/bundle-update-reasons.ts`。
- 内置 AIHub 的首次使用提示（`settings/AihubIntro.tsx`）：Mac 上内置 AIHub 默认启动（`PF_STATION_AIHUB_DEFAULT=on`），但不会自己建项目。所以内置 AIHub 正在运行、它里面还没有项目、也没有工作空间绑定到它时，设置 › AIHub › 连接 顶部显示一块「内置 AIHub 已就绪」（只在这一页，dev.30 K16；每次打开这一页重读项目）：管理员名、数据只存本机或此主机，以及下一步和次要按钮「去绑定工作空间」（切到「工作空间」页）。「不再提示」按主机记住：存在主机的界面状态 `builtinAihubIntro`（`/api/client-state`，`{dismissed: true, at}`），所有浏览器和 Mac 应用都不再显示；读不到时不显示。工作空间里内置 AIHub 的项目下有「新建项目〈目录名〉并绑定」：目录名可用作项目名时一键完成，否则（或想换名）原地输入名称，Enter 新建并绑定；主机先在内置 AIHub 新建项目（自己成为维护者），再绑定到这个工作空间，哪一步失败就写明哪一步（项目已建但未绑定时，勾选上方列出的项目即可重试）。
- 设置 → 工作空间（独立的设置页）原地编辑：名称在原处改、Enter 保存；「启用」开关即时生效；每个运行中或降级的 AIHub 的项目勾选即保存（候选来自 `pf projects list`；读不到列表时手动填写、Enter 保存），主机逐个校验项目、以 `--expect-hash` 写入 pf 映射并运行 pf init；未通过校验时勾选退回并写明原因，Cell 文件已变化时提示刷新后重试。清空一个 AIHub 的项目即解除映射，即使这是该 AIHub 唯一的工作空间（AIHub 变为未绑定）。同一个 AIHub 里一个项目只能绑定一个目录：已绑在别处的项目注明「已绑定到工作空间 X」，勾选时显示「项目 X 已绑定到工作空间 Y」，并给出「从 Y 解绑后绑到这里」（内部两步：先从 Y 解绑，再绑到这里，中途失败时项目处于未绑定，可直接重试）。列表栏 240px：先列启用的工作空间，末尾「＋ 添加工作空间」（打开侧栏「+」的同一个对话框，盖在设置上；关掉对话框后设置停在新工作空间，dev.30 S12），再是「已停用」和「未登记」两小节；停用的用详情里同一个「启用」开关重新启用（K19）；页头右侧「刷新」重读整个工作空间索引（K20）。详情页的「维护」节「重新初始化」对每个映射的 AIHub 各跑一次 pf init（没有映射时跑一次），全部回答前按钮不可用，失败的一行可单独重试（侧栏「重新初始化」打开这里）。页末「危险操作」的次要小按钮「删除工作空间」只在这里：确认框先检查能否删除（有在途工单、未精简的 capsule、运行中的会话或终端时列出原因并拦下，可「重新检查」），列出要解绑的 AIHub·项目、要删除的目录和保留为只读历史的会话数，写明「无法恢复。要留文件，请先在侧栏「⋯ → 导出」」，错误留在框内，输入工作空间名称后才能「永久删除」：主机逐个 AIHub 删记忆策略表并解绑（带哈希校验），再删目录，最后注销登记。列表里每个工作空间的副标题和详情页头都是它的主机位置（Mac 本机的详情页头另有「在访达中显示」）。pf 有映射但未登记的目录可在此「登记」：只有主机根目录下的一级文件夹能登记，更深的目录注明不能登记。设置 › AIHub › 连接 的 AIHub 详情：标题是「AIHub <ID>」加状态徽标，下面「连接」节逐行列出地址、机器 ID、心跳、工单执行、有效并发上限、配置文件（K26）和「AIHub 密钥」（新密钥只经 stdin 交给 `pf cell rotate-key`，由 AIHub 校验后写入，提交后输入框立即清空）；工单运行与排队数已挪到大盘（Q12）。「工单执行」在 pf 不让这个 AIHub 执行工单时写明原因：没有映射工作空间时行内有「去工作空间映射 ›」（S11），未声明或不可用的模型凭据来源时指向「AIHub 配置」里的「模型凭据来源」（与默认连接共用 / 未声明，写 `pf config set model.source`，重启主机后生效，Q12），执行引擎未运行时说修正页顶原因后自动恢复。「AIHub 配置」不能改时在节下写明原因（未连接 / 此 AIHub 未运行 / 主机未报告）。「工作空间映射」每行带「编辑 ›」跳到那个工作空间。非默认 AIHub 的页末「危险操作」有次要小按钮「移除 AIHub」：确认框三条要点（`pf cell cleanup` 命令收在「了解更多」），确认后由主机运行 `pf cell remove`，Host 停止该 Cell、删除它的本机配置文件（含工作空间映射），状态目录保留；Cell 仍有工单、排队提交或运行中的任务时 pf 拒绝，原因（pf 原文折叠在「详情」里）留在确认框内；成功后提示「已移除 AIHub <ID>，本机历史保留。」并回到 AIHub 列表。
- 设置 › AIHub › 项目：读取状态用一行「正在读取项目…」或一句错误；AIHub 不接受此连接的密钥（`AUTH-401`）时分组下有「更换密钥 ›」，跳到 连接 页这个 AIHub 的密钥框（S13）；移除成员、删除仓库的入口是行尾的 plain 小按钮，与角色下拉、地址拉开（K18），确认框写清后果，被拒时原因留在框内。
- 设置 › AIHub › 用户（`SettingsUsers.tsx`，owner W:859）：只在主机的密钥是某个 AIHub 的管理员时列在导航里（设置打开时 `GET /api/settings/users` 读每个 AIHub 上的本人），`openSettings('users', { cell })` 对非管理员落在 连接。页面列出该 AIHub 的用户（显示名、ID、人/机器、角色、密钥数），列表末「＋ 新增用户」原地填显示名、类型、邮箱（人类必填）、角色（`pf users create`）；每行「发密钥」（`pf api-keys create --user`）把新密钥显示在行下，只显示这一次，「复制」「我已保存」，收起后页面不再保留明文。
- 两种 Harness 共享 `/api/sessions`、会话详情与删除未用会话、`/api/agent/new` 的 `ensure_session`，单会话的 `prompt`、`abort`、`lease` 路由，以及页面事件流 `/api/stream`。Claude Code 是否可用只看主机的 Harness 安装状态（`GET /api/harnesses`，连接时读一次，之后随每次安装状态的读取更新）：已安装，或已安装且正在更新，才能运行；读不到时 Claude 会话只能查看历史。未知 Harness 可查看历史。
- Android 应用里的主机页面（`mobile-shell.ts`：桥的 `platform: 'android'`，或 UA 带 `PolyforgeAndroid/`，`<html data-shell="android">`）：返回键按浮层栈逐层后退（对话框、弹层、菜单、抽屉、面板、详情的「返回列表」、数据页，最后交给应用）；顶栏工具与桌面相同（工单、团队消息、文件、终端、主题，各 44px 宽，360 宽也放得下；文件和终端在手机上是铺满宽度的面板，返回键关闭），抽屉是工单、记忆、工作流（手机上只读）、AIHub，底部是设置（dev.30 M-NAV；没有「数据迁移」，迁移只从工作空间「⋯ → 导入」或添加工作空间时打开）；顶栏左边是与桌面同样的主机菜单（owner 12-05「乙」，`app-hosts.ts` 的 `phoneHosts()`）：每次打开读 App 保存的主机（App 列表的顺序，当前主机打勾，离线／被拒绝的写 App 给的原因，移除了本机的写「已移除」并提示在「添加主机…」里重新配对），点一台由 App 先登录再换页，失败时本页不动、提示 App 给的原因（App 的调用意外抛错时提示「切换主机失败：<原因>」）；「添加主机…」回 App 自己的主机列表（扫码配对、添加只在那里）；dev.30 之前的 App 没有这三个桥接成员，不显示这个菜单；打开设置的各个入口与桌面相同（dev.30 M-NAV）：不指定页的（抽屉底部「设置」）打开设置的分组列表，指定页的（工作空间「⋯ → 重命名」、数据页「设置 Polyforge」、没有可用 Harness 时的新建会话等）直接到那一页（手机两级设置见 M-SETTINGS 一段）；记忆页在手机宽度下是「列表 → 详情」两级。
- 配对二维码（设置 › 主机 › 手机，`settings/SettingsDevices.tsx`；规则在主机侧 `devices.ts`，见[主机服务说明](../workstation/service/README.md)的 Paired phones 段）：码是 `<origin>/app/pair#v1.<ticket>`；地址是 tailnet 外的 `https://`（直连 IP，Caddy 内部 CA 签的证书）时，主机在后面加 `.<指纹>`（CA 证书的 SHA-256，base64url），码下方的「主机证书」一组显示同一指纹（`AB:CD:…`），安卓 App 扫码时先下载 CA（`GET /api/devices/ca`）按指纹核对，只对这台主机信任（polyforge#286 dev.31 HTTPS-PHONE）；主机读不到自己的 CA 时（`caMissing`：较早安装包的 Caddyfile／compose）码不带指纹，并提示在服务器上用 0.3.0-dev.31 或更新的安装包 `--upgrade` 一次或改用 ts.net 地址。`/app/pair`（`PairLanding.tsx`）与粘贴配对链接（`browser-pairing.ts`）接受带或不带指纹的片段，浏览器只用票据：浏览器直连 IP 仍要先手动信任主机的 CA（导出方法见 `../workstation/README.md`「HTTPS 与外层代理」），或开启对外访问用 ts.net 地址。测试：`test/settings-devices.spec.ts`、`test/pwa.test.ts`。
- 每个主机页面只有一条长连接：页面事件流（`GET /api/stream`）。会话窗格的订阅（同时最多 4 个）和终端都是这条流上的通道，用短请求打开、关闭和输入，所以 HTTP/1.1 下也不会占满浏览器对同一主机的 6 条连接；同一主机开多个页面（浏览器标签）时各有各的流。流断开时，每个窗格按下面的恢复流程重新订阅，新订阅共用重新建立的一条流；终端不随旧流结束：主机让它继续运行最多 30 分钟，页面在新流上把它接回来（见下方「终端」）。
- 主机里有进程因超出内存上限被系统结束时（主机发 `host-memory` 帧，见 workstation/service/README.md「Event stream」），开着事件流的窗口各弹一次提示：「主机内存不足，系统结束了一个进程（可能是正在运行的会话）。可在 设置 → 主机 → 此主机 → 资源上限 调高内存。」（句子在 `WORKSTATION_COPY.resources.oom`）同一次结束只提示一次；没开会话订阅或终端的窗口收不到。
- 打开空闲历史不会启动 Agent。发送前等待订阅的 `connected`。断线后执行有界重连，恢复时检查 lease、重读历史，并读取仍在运行的会话快照。会话和草稿保持原位。超出重试预算后，在消息列表顶部继续下拉即刷新历史（与会话列表同一手势和细指示，没有刷新按钮）。发送回执丢失时，先下拉刷新并核对历史，再决定是否手动重发。
- 每条消息下方的操作同 Pi Web：用户消息为「复制 · 从此处编辑 · 新会话 · 时间」，回复为「复制 · 时间」（时间只在一轮最后一条回复下），按钮在悬停或键盘聚焦时出现；手机没有悬停，点按这条消息显示，再点一次或点别处收起，按钮隐藏时点按落在消息上而不触发按钮，键盘聚焦仍显示，时间常显。「新会话」从这条消息之前分出独立会话，在同一窗格新开标签（`fork`，按历史行 id）。「从此处编辑」把消息原文放进输入框，发送后在同一会话内从这条消息之前继续（`prompt` 带 `editOf`）：Pi 由主机在原生会话树里换到新分支，Claude 以 `--resume-session-at` 截断续写，被替换的轮次留在原生记录的旧分支上；Claude 的首条消息和压缩前的消息无法这样编辑，主机拒绝并提示改用「新会话」。输入框上方的状态行只保留「空闲/运行中」和「总结」。会话宽度为「适度」或「窄」时，输入框上方的分隔线、提示、信息行和输入框与消息列同宽、居中。
- 在设置里保存 Harness 相关设置（连接、模型、默认值、启用停用、Effort 档、Harness 安装与登录）后，所有打开的会话立即重读 Harness、模型与 Effort 选项（主机同时丢弃各会话 30 秒的目录缓存）；关闭设置时再同步一次。
- 设置 → Harness（`SettingsModels.tsx`，dev.30 SETPAGE-HARNESS）：页顶用分段选择 Pi 或 Claude Code，下面四节各标作用范围「此主机」，可由 `openSettings('models', { harness, section })` 直接打开到某节：`install` 安装状态、`auth` 授权状态（登录）、`models` 模型列表管理、`defaults` 默认值（会话里的「管理连接」到 `auth`，Harness 选择里的「打开 Harness 设置」到装不了的那个 Harness 的 `install`）。「默认值」里的「新会话默认权限」每个 Harness 一份，是和会话权限按钮同一张主机预设表（`GET /api/settings/session-defaults` 每行的 `permission: {requested, presets, description}`）：下拉列出五个预设（名称加强度标签），本机不可用的照列、标「（本机不可用）」、不能选，字段下写已选预设的说明（主机的话）和不可用的原因；已存的点不是任何预设时显示「自定义」；选中后 `POST {harness, access}`。页标题右边唯一的「刷新」重读本页全部内容（安装状态、Claude Code 登录、主机设置与模型目录、连接、默认值），各节没有自己的刷新。主机没替换操作者自己的 skill 目录时（`GET /api/settings` 的 `issues.skill`，Harness 会话读的 skill 链接），本页页顶的提示位写明。「安装状态」：进入 Harness 页、窗口或设置弹框重新获得焦点时自动重读（`GET /api/harnesses`；首次读取之后的重读不再显示「正在检查」），安装中自动轮询并显示「正在安装… 已用 N 秒」（主机给的 `startedAt`）。安装或更新失败时，状态下面是主机给的一行原因（`error`），旁边「复制详情」复制原因和主机给的 `detail`（失败的步骤、错误、npm 输出末尾，已脱敏）。「更新到最新版」（下载图标；未装好时是「初始化」）左边的「npm 源」下拉是主机共用的安装源，Pi 和 Claude Code 两页显示同一个，选了立即保存，安装或更新进行中不可改，当前地址在它的悬停提示里：npmmirror（默认）、官方 registry.npmjs.org 或自定义 https 地址（选「自定义地址…」后地址框出现在安装状态行下面，Enter 保存，× 或 Esc 取消；页面先查 https，主机再规范化并保存，保存后下拉显示「自定义：<主机名>」；拒绝时显示主机的原因）。
- 设置 → Harness → Pi 的「安装状态」在 Pi 就绪时多一行扩展状态（`GET /api/harnesses` 的 `piExtensions`，随安装状态一起重读），三种：「子代理、后台任务 · 已启用」（主机自检通过）；「子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）」；「子代理、后台任务 · 降级：<原因>」（自检失败或启动时降级，红字，原因整句显示、可折行）。主机没给状态时不显示这一行。
- 设置 → 子代理（`SettingsSubagents.tsx`，独立的设置页，读一次 `/api/settings/subagents`，分「Pi」「Claude Code」「自定义类型」三节，各标「此主机」；读取中显示「正在读取子代理设置…」，读失败一句原因加「详情」和「重试」；主机说明只读原因时在页顶写一次）：Pi 有「启用子代理」（默认开；关后新会话没有 Agent 工具，运行中的会话不再派新子代理）、「子代理数量」（每个会话同时运行的上限，1–32，默认 20，每个约 110 MB；原地编辑回车保存，越界或非整数红字说明且不发请求）、「子代理模型」（「跟随父会话」或一个能力档；下方写明实际模型，能力档未配置或没有可用的 Pi 模型时写明沿用父会话模型；选能力档时给「去能力档 ›」）。Claude Code 一节：「启用子代理」（默认开；关后新会话不能派子代理，运行中的会话重开后生效）、「子代理数量」（留空=Claude 默认 20，1–32）、「子代理模型」（「沿用 Claude 默认」/「跟随父会话」/能力档；后两者为严格模式，忽略调用和类型里的模型），「了解更多」里说明子代理不能再派子代理等规则，末行列出 Claude Code 可用的自定义类型。「自定义类型」一节（`SettingsSubagentTypes.tsx`，两个 Harness 共用，文件在主机 `~/.pi/agent/polyforge/agents/*.md`，目录在「了解更多」里）：每个类型一张卡（内置与自定义、无效文件及其每条错误和文件名），列表末尾「＋ 新建类型」打开编辑对话框（名称、说明、系统提示词、模型、给 Pi 用的工具与可选模型/思考档位、给 Claude Code 用的工具与可选模型、worktree），卡上「编辑」「删除」（先确认，失败原因留在确认框里），主机按字段返回的错误显示在对应字段下。dev.26 之前的主机没有这个路由，页面写明「此主机版本没有子代理设置，请先升级主机。」
- 设置里的值都原地编辑（`settings/inline.tsx`）：点值即编辑，没有编辑/保存/取消按钮；Enter 保存（转圈后闪对勾），不合法不保存并在原处红字说明；有改动时末尾出现 ×，点 × 或按 Esc 撤销（此时 Esc 不关设置）；焦点离开字段或字段组即取消，组内切换、切到别的窗口不算；一组字段（如连接的名称、协议、地址、Key）整组保存与撤销，主机拒绝时原因写在它指明的字段下，没指明或组里没有该字段时写在组末；开关、下拉、单选、多选改了即生效，主机拒绝时回到原值并显示原因；密钥只显示「已配置」，输入新值按 Enter 即替换；新增是列表底部「＋ 添加…」原地展开的空白组。只有危险操作的二次确认、添加远程主机的 SSH 向导和系统原生对话框仍是弹框。设置对话框（`SettingsView.tsx`，dev.30 SETFRAME）：左栏是分组导航（`settings/nav.tsx` 的 `settingsNav`，桌面与手机共用一张表）——界面（外观、使用偏好、终端）、主机（此主机、GitHub、对外访问、手机、开发环境）、Harness、子代理、能力档、AIHub（连接、项目）、工作空间；没有二级列表，1280 宽窗口下页面列约 730px（能力档、AIHub 等页里的对象列表仍是 240px）。没有底栏和「完成」，× 或 Esc 关闭；改动在原处出✓，按钮动作的结果写在按钮下。页面统一用 `settings/ui.tsx` 的共用件：页标题 19/500、节标题 15/600（上留 24px 加节线，标题旁小字写作用范围：本设备／此主机／AIHub〈名〉· 团队共享／外部账号）、行标签 13/400；只有「标签｜控件」一种行，标签列 200px、控件左缘对齐、行间不画线，说明在行下整宽；可编辑文本常显浅边框。页顶只有一个提示位（本页的读取态、引擎未运行等，多条时「另有 N 条」）。`openSettings(page?, { host, cell, project, workspace, harness, focus, section })` 打开到指定页和位置（不给页时回到上次看的页，记在主机界面状态 `settingsPage`）。滑块拖动或按方向键时立即显示新值，停下 300 ms 后只写一次，只这次出✓。手机上（`mobile-shell.ts` 的 `onPhone`）设置铺满整屏、分两级（dev.30 M-SETTINGS）：第一级按同一张导航表列出各组的页（界面、主机、AIHub 在组名下，其余是无标题卡片，行高 48px），第二级是页面，头部是「←」和页名，下一行小字写路径（设置 › 界面）；←、Esc 和手机返回键逐级后退，在列表上关闭设置；`openSettings()` 不给页时手机上打开列表，给页时直接到该页。第一级的行右侧写该页的摘要值（`settings/nav.tsx` 的 `summary`：外观的主题、终端的字号、此主机的名称、Harness 已安装几个、AIHub 连接与工作空间各几个），只用设置已读到的数据，读到前不写；桌面导航不显示（dev.31 PHONESET）。列着对象的页（Harness、AIHub › 连接、项目、工作空间、能力档）在手机上再深一级（`settings/ui.tsx` 的 `useDetailLevel`）：页面先是列表，点一行进入该对象、铺满整屏，头部是对象名，下一行写到该页的路径（设置 › Harness、设置 › AIHub › 项目），页头的说明与「刷新」只在列表一级；←、Esc 和返回键先回到列表并聚焦刚才那一行；对象被删除或移除后回到列表；`openSettings` 指明了对象（`harness`、`cell`、`project`、`workspace`，或 Harness 的 `section`，见 `nav.tsx` 的 `detail`）时直接到该对象。手机上的行：开关、只读值、按钮与标签同一行靠右，文本框、下拉、滑块、分段选择放在标签下整行，说明在标签下；控件高 44px，输入框文字至少 16px（iPhone 不会放大）；页标题与头部同名时不再重复。会断开这台手机的操作（关闭对外访问、退出 Tailscale、移除这台手机）手机上照样能做，确认框多一句「这台手机会断开。」（owner Q1）；App 里的「此主机」没有「退出此浏览器」（登录归 App 管）。手机上页内的确认框是屏幕底部整宽、两个键并排，其他对话框（编辑、向导）铺满整屏；只在悬停时才有的说明（npm 源、子代理类型的完整模型名、项目被哪个目录占用）直接显示。
- 设置 → Harness 的「授权状态」：Pi 先列自己的服务商授权（已存的 API Key 原地替换，OAuth 在 Pi 中管理），列表末尾「＋ 添加 API Key」原地展开预设服务商与 Key（S9）；然后是每个已存连接一张卡，最后「＋ 添加连接」原地展开第三方网关的表单。Pi 的第三方 API 可选 OpenAI 兼容（Chat Completions）、OpenAI Responses、Anthropic Messages 三种协议（写入 Pi `models.json` 的 `api`；隔离权限即项目内隔离、只读隔离只支持 Chat Completions，选另两种时表单里写明）；Claude Code 只有一个 Anthropic 网关，它的登录块「Claude Code 登录」未登录时「开始登录」是本页唯一的主按钮，已登录时「重新登录」是次要按钮，登录进行中「提交」是主按钮。连接卡上「测试连接」由主机按协议用已存的 Key 请求网关的模型列表，失败时写明原因；「删除连接」在卡片末尾单独一行（小号、无边框），先确认，主机拒绝时原因留在确认框里（框已关就弹提示）。填好地址和 Key 后「读取模型列表」由主机代读网关的模型列表（可搜索、可多选，默认不选；列表报告的上下文长度和图片输入预填，之后可改），读不到时写明原因并可手动输入模型 ID；新连接添加时只引用读列表时交给主机的 Key，不再传一次。「模型列表管理」里每个已配置连接一张卡，卡上「选择模型」打开同一列表（用已存的 Key），勾选即添加、取消勾选即移除；原生模型目录只读，默认折叠。被默认值或能力档引用的模型拒绝停用或移除时，原因下面给「去默认值 ›」「去能力档 ›」（S10）。路由见 [主机服务说明](../workstation/service/README.md) 的 `/api/settings/connections` 段。
- 设置 → 能力档：页头写明「只对此主机」，模型顺序一节标「此主机」。`default`（主力模型）和 Bundle 工作流步骤用到的档位（如 `cheap` 便宜、快，`mid` 中等）总在列表里，未配置时标「未配置」。「添加模型」从主机已配置的模型连接里多选（可搜索，按勾选顺序追加），顺序可拖动或用方向键调整；没有模型连接时提示先去 Harness 配置（「去 Harness ›」打开它的授权状态）。每个候选的「删除」是小号无边框按钮，先确认（主机拒绝时原因留在确认框里）；调整顺序被拒时原因写在被移动的那一行下。候选按模型名和连接名显示（如「gpt-6.2-sol · gmi-sub2」，带 effort 时加「· 思考 高」），不显示 `pi:<provider>/<id>`，按钮名称、读屏播报和提示也一样；连接已删的候选显示模型 ID（`/` 后面一段）和「未在已配置的模型中」。搜索仍可按 ID、模型名或连接名匹配。「档位怎么用」收在页内的「了解更多」里。Harness →「默认值」在主机只给了值、没给选项时，只读显示模型 ID（非托管连接时加「· 服务商」），托管连接的内部键 `polyforge-<uuid>` 不显示。模型 ID 可以含冒号（如 `qwen3:32b`），pf 只把最后一段是 effort 名（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）的读作 effort，所以 ID 以这样一段结尾的模型不能作为候选，选择器下方列出它们。「新增档位」须同时填名称并选至少一个模型。移除最后一个模型时，内置档位回到「未配置」，自定义档位一并删除（`pf config unset step_tiers.<档位> --host`）。路由见 [主机服务说明](../workstation/service/README.md) 的能力档段。
- 界面可回答主机通过事件流提供的确认、选择、文本输入和编辑请求。过期请求无法再提交，回执未知时保留提示。主机未向桌面提供的请求无法在此回答，界面提示「未显示时可在此停止」。点击「停止」后等待主机确认。若后台任务阻止停止，桌面会列出受影响的任务，它们结束后才能停止（Pi 的后台任务可在运行列表的详情里单独停止）。停止后会话显示「已暂停」，点「恢复」重新连接同一会话的运行时。事件流断开（自动重连中或重连用尽）不在会话区提示，由页面顶部的连接状态条显示（见下条），其「立即重试」与在消息顶部下拉刷新相同；会话区只提示会话本身的问题（AI 进程退出、发送失败、主机拒绝等）。
- 页面顶部只有一个连接状态条（`ConnectionBar.tsx`，手机、Mac 应用、浏览器同一组件，位于工具栏下方居中）：任一到主机的链路（事件流、短请求、各会话、各终端、安卓应用的恢复、系统网络）断开超过 3 秒才显示「网络断开，正在重连…」和「立即重试」，有待发消息时附「n 条消息待发送」；3 秒内恢复不显示；恢复后显示「已重新连接」约 2 秒后消失。各处只向 `shared/connection-status.ts` 报「断开 / 恢复」，不自己画断线提示；系统 `offline` 只在页面主机不是本机回环地址（127.0.0.1、localhost、::1）时算断开，`online` 时立即重试所有断开的链路。安卓应用的恢复经 `window.polyforgeClient.onConnection` 报给它，「立即重试」经 `retryConnection()` 让应用立即探测一次。它不说连接时，同一位置还承载 HTTP/1.1 下页面太多的一句提示（见「调试面板」末条）。
- 断网时发消息（会话的实时连接已断，或状态条认为断开）：消息进本地待发队列（`renderer/send-queue.ts`，存在页面的 localStorage，刷新后仍在），会话区立即提示「网络已断开，恢复后自动发送。」并给「取消发送」；原文留在输入框（待发期间只读），取消后可继续编辑。每个会话最多一条待发消息；连接恢复（会话重新连上、状态读取成功或状态条转为已连接）后自动发出，状态条附「n 条消息待发送」。每条写请求带自己的请求 ID（`Idempotency-Key`），发送中断网、回应丢失（`AnswerLost`）时消息照样进队列，提示「网络中断，发送结果未知；恢复后自动重发，不会重复。」，恢复后用同一请求 ID 重发、不再核对会话状态，主机按 ID 只执行一次并回放第一次的结果；此时取消则回到「发送结果未知」的核对提示。主机重启会清空它记住的请求 ID（只在内存里）。
- 事件流断开后会话先续传：每个会话事件带递增序号（`seq`），重连时用同一 watch 带上次的 `epoch` 与序号（`resume`），主机还保留缺的那段就只补发缺的，会话区保持原样（流式回复、运行列表、待答请求都不清空，也不重读历史）；主机已不保留（缺口太长、主机重启）才回到原来的重读历史。主机每 10 s 发心跳，页面 30 s 收不到任何帧即判断断开（三次心跳）；页面回到前台、状态条「立即重试」或系统 `online`、网络类型变化（`navigator.connection` 的 change）都立即重连，不等退避；事件流在有频道时意外断开即上报状态条的 `stream` 链路，页面按 1/2/4/8/10 s 退避重开事件流直到连上。
- 输入框上方的运行中列表：子 Agent 在前（spark 图标、紫色），任务在后（终端图标、「任务」徽标、青色），各按开始时间排列（主机上报的时间，没有时用页面首次看到的时间）；列表最高 80px，超出时在列表内滚动。Claude 的后台 Bash、Monitor 和前台子 Agent，点击后展开所在折叠并定位到卡片。Pi 扩展的后台任务和后台子 Agent 点击后在会话右侧打开详情抽屉，Esc 或「关闭详情」关闭，焦点回到列表。抽屉内容按类型分：
  - 后台任务：命令、状态、耗时、日志和「停止」。日志走 `GET /api/sessions/<id>/background/<taskId>/output`，每次最多 8 KiB：先读末尾，运行中每 2 秒再读，结束后再读一次；滚到顶部或点「加载更早日志」读更早的部分（`before`），最多保留 1 MiB。「停止」先在抽屉里确认，再发 `POST …/stop`；主机拒绝时写出原因，任务的结束以主机的事件为准。
  - 后台子 Agent：描述、Profile、状态、耗时、工具调用和只读的子会话记录。记录走 `GET …/transcript`，运行中每 3 秒再读。
  - 两种都有「定位到卡片」。任务结束后抽屉仍开着，显示最终状态。刷新页面后重新订阅，主机重放仍在运行的工作，列表按原开始时间重建。
- 会话空闲时可在输入框工具栏选择主机目录中的模型和 Effort，发送首条消息前也可配置。运行期间控件保留当前选择并禁用。模型按钮的提示写明运行时报告的模型和 Effort，权限按钮（`SessionPermissions.tsx`）显示已请求的权限：预设名加强度标签「软约束」或「隔离」（「全部放行」不加），不是任何预设的点显示「自定义」；按钮的名称写明已请求和当前生效的权限，缺失值显示「未报告」。菜单标题注明「下次启动生效」，列出主机给的五个预设：全部放行（默认，Pi 和 Claude 都按原生默认运行：可直接运行终端命令，不逐条确认，并加载技能）、按需确认、防误操作、项目内隔离、只读隔离；每行的说明和本机不可用的原因都是主机按 Harness 写的（`GET /api/sessions/<id>/permissions` 的 `presets`），页面不写死任何说明；不可用的预设照列，标原因、不能选。选中后 `POST {access}` 提交主机给的那个点。已请求的权限不可用时，菜单上方写主机给的原因，选「全部放行」即回到原生默认。运行中权限按钮禁用。
- 输入框旁的用量环显示主机报告的上下文用量（百分比与「已用 / 上限」tokens）。空闲会话取自 lease，运行中随事件流更新；未报告时显示「用量未报告」。点开用量环是「上下文用量」弹框，只放本会话的数据：标题下是 Harness 与模型；顶部「已用 / 窗口 tokens」和百分比，下面的进度条在自动压缩阈值处有一道虚线刻度；然后是「距自动压缩还剩 N tokens」（Harness 关了自动压缩时为「自动压缩已关闭」）、「上下文构成（估算）」（仅 Claude：按 Claude 给的顺序列出占窗口的分类及其 tokens 和占比，延迟加载的工具定义合成一行灰字；剩余空间和压缩缓冲不单列）、「本会话累计」（输入、输出、缓存读、缓存写，有缓存时加缓存命中率，费用大于 0 时加「估算费用（按标价）」；Claude 含子 Agent），最后是统计口径的脚注。主机没报告的数据整行不显示，不写「未知」；一项都没有时只显示「发送消息并收到回复后显示用量。」。用户消息显示发送时间（如「11月25日 14:51」），排队的引导与后续消息逐条列出首行。
- 回复流式输出期间，这一轮的头部（「pi/glm-5.3」那一行）在模型名旁显示估算的输出 Token 数（「↓ 120」）和速率徽标（「45.2 t/s」），照搬 Pi Web（`src/renderer/stream-token-rate.ts`）：按回复文本估算，CJK 字符 1 个算 1 个 Token，其余每 4 个字符算 1 个，文本只追加时只算新增部分；速率从该回复第一次计到 Token 时起算，满 0.5 秒才显示，每 300 ms 更新，四档颜色取主题色（≥50 用强调色填满徽标，≥30 绿、≥15 琥珀、其余红为浅底色字；雾青的强调色是青绿，填满才与绿档分得开），徽标提示写明档位与区间；回复结束后两者消失，提示写明是估算。起算点按回复的时间戳与模型记在页面里（最近 32 条），所以切到别的会话再切回时，主机在新 watch 开始时把这条回复至今的文本连同它最初的时间戳、provider 与 model 重放一次（[主机服务说明](../workstation/service/README.md)），流式行显示整段至今文本（含切走期间流出的），Token 数含已流出的部分，速率接着最初的起算点算；已结束的回复不重放（历史里已有）。没有时间戳的回复（或页面重载后加入的）同样只计加入后的部分。Claude 与 Pi 相同；思考与工具参数不在事件流里，不计入。
- 附件和记忆引用随草稿按会话保存：附件（每条最多 8 个、合计 20 MB）显示在输入框内，非图片文件先上传到 `.polyforge-attachments/`，发送时在正文后附 `@路径`；记忆页「引用到当前会话」把记忆作为可移除的引用附上，发送时以 `［引用记忆］标题` 块拼在消息末尾。
- 输入框续写 Markdown 列表（owner 2026-12-04，`src/renderer/markdown-list-continuation.ts`，移植自 Pi Web）：会话输入框、团队消息的回复框、工单的「答复原文」、子 Agent 的「插话」和建工单的「目标」里，在列表项上换行（桌面 Shift+Enter；「发送快捷键」为 Ctrl/⌘+Enter 时的 Enter；手机上的回车；团队消息与「目标」里的 Enter）自动接上下一项：有序 `1.`／`1)`（编号加一，补零位数不变）、无序 `-`／`*`／`+`、任务 `- [ ]`（新项不勾选）、中文「1、」（最多 3 位数字，「2020、」不算），保留缩进；在空项上换行则清掉标记、结束列表。分隔线（`---`）和代码块里不续写，有选中文字时照常换行，输入法组字中不触发；续写是一次普通编辑，`Ctrl/⌘+Z` 一次即撤销。文件编辑器、工作流文件、扩展的编辑框和设置里的文本框照常换行。
- 手机上回车总是换行（owner 2026-12-05，`mobile-shell.ts` 的 `onPhone`：安卓和 iPhone App 里不论宽度，浏览器里是触屏且宽度不超过 700px，即样式表里手机布局的条件）：会话输入框、工单「答复原文」、子 Agent「插话」都只用发送按钮发送，Ctrl/⌘+Enter、Alt+Enter 也不发送；发送、引导、后续消息按钮的提示不写快捷键，「答复原文」下的提示改为「回车换行，点右侧按钮提交。」。设置 → 界面 → 使用偏好的「发送快捷键」只管桌面，下方注明「手机上回车总是换行，用发送按钮发送。」。
- 会话里的图片点击放大（owner 2026-12-04，`src/renderer/ImageZoom.tsx`，交互仿 Pi Web 的 `ImagePreview`）：输入框里待发送的图片附件、回复 Markdown 里的图片、文件视图里的图片都是可 Tab 聚焦的按钮，点击或回车打开全窗口查看层（深色遮罩，整张图适应窗口、保持比例，小图不放大）。滚轮（含触控板双指缩放）以指针为中心缩放，手机上双指捏合缩放；双击（手机上双击）在「适应窗口」和放大（适应的两倍，大图则为原尺寸）之间切换；放大后用鼠标或单指拖动平移，图片边缘不会拖进画框，始终看得见。Esc、右上角 ×、点击图片以外的空白处都会关闭，焦点回到原图；手机 App 的返回键同样先关闭它。「打开原图」在新窗口（浏览器里是新标签）打开图片本身，「下载」按附件名保存（无名时为「图片.<扩展名>」，缺扩展名时按类型补上）。安卓和 iPhone App 没有新窗口，不显示「打开原图」；App 的桥有 `saveFile`（dev.30）时「下载」改叫「保存」，交给 App 保存（安卓存进「下载」，iPhone 弹分享面板），没有 `saveFile` 的旧版 App 不显示这个按钮。回复里的图片只显示两种来源：`data:` 图片（PNG/JPEG/GIF/WebP），以及会话目录里按相对路径引用的图片（经主机 `file-download` 路由读取）；网络地址、绝对路径、含 `..` 的路径和读不到的图片仍显示为「[图片：说明]」（页面 CSP 只允许本源和 `data:` 图片）。已发送消息里的图片和工具结果里的图片（owner 2026-12-04，`src/renderer/HistoryImages.tsx`）：主机把图片随历史存下（主机服务说明的 History images 一节），历史里显示缩略图（最宽 240px、最高 160px，保持比例；消息的在消息下方靠右，工具结果的在工具卡片的结果下方），点击同样用这个查看层放大，「下载」保存为「图片-<sha256 前 8 位>.<扩展名>」；图片读自本会话的 `GET /api/sessions/<id>/images/<sha256>.<扩展名>`。超过单张 5 MiB 或本会话图片已满 100 MiB 时主机不存，历史里该处写「图片未保存：超过单张 5 MiB」或「图片未保存：本会话的图片已满 100 MiB」；读不到的（例如文件已不在）显示「[图片]」。本改动之前写下的历史只有占位，照旧显示「[图片]」，不回填。
- 图块和 SVG 文件点击放大（owner 2026-12-05，`src/renderer/MarkdownDiagram.tsx` 的 `PictureView`）：会话、记忆和 Markdown 文件里的 ```svg / ```mermaid 图，以及文件视图里的 .svg 文件，图本身就是可 Tab 聚焦的按钮，点击或回车用上面同一个查看层打开，缩放、平移、双击、双指捏合和各种关闭方式都相同。查看层里挂的是同一份消毒后的 SVG（`svg-sanitize.ts`，不另走一遍、也不转成位图），每次缩放按新尺寸重画，任何倍数都清晰；整张图适应窗口，比窗口小的图也放大到适应（矢量图不受「小图不放大」限制），底色是图卡片的底色，随主题变。查看层没有「打开原图」「下载」，保存仍用图卡片标题栏的「SVG」。
- 会话回复里的文件路径点开在右侧栏「文件」中（owner 2026-12-04，`src/renderer/file-link.ts`、`FileLinks.tsx`，仿 Pi Web `MarkdownBody` 的本地文件链接）：href 是相对路径、绝对路径或本机 `file:` 地址的 Markdown 链接，以及读起来像路径的行内代码（带 `/` 且最后一段像文件名，或单独一个常见源码／文档扩展名的文件名、`Makefile`、`.gitignore` 这类名字；含空格、`:`（行号除外）、`~`、`@`、通配或 shell 字符的不算），显示为链接样式的按钮，可访问名称为「在文件浏览器中打开 X」（带行号时加「第 N 行」），文字仍可随回复一起选中，指针为手形。路径可带 `:行`、`:行:列`、`:行-行` 或 `#L行`。正文纯文本不识别路径，工具卡片里的路径不可点（Pi Web 也不可点）；网页链接照旧在新标签打开。网页链接若指向仓库里的源码文件（代码托管站 `blob/<ref>/` 之后的路径，如 GitHub、GitLab 的 `-/blob/`、Bitbucket 的 `src/<ref>/`、raw.githubusercontent.com；其他网站取整个 URL 路径；末段须有源码或文档扩展名，网页、目录、压缩包不算），链接后多一个小文件图标「在文件浏览器中打开 X」（带 `#L行` 时加行号）：点链接仍打开网页，点图标把该路径当相对路径在工作空间里找（同下），打开本地那份。渲染时不请求主机，点击时才查找（dev.30 FILELINK2 起找遍本主机已登记的工作空间）：绝对路径在会话目录内就在会话目录打开，否则由主机的 `workspace-search` 认出它所在的已登记工作空间并在那里打开，不在任何已登记工作空间里就说明「X 不在本主机的工作空间里，文件栏只打开工作空间里的文件。」、不打开；相对路径先按会话目录、再按工作空间根找（落在会话目录外时在本工作空间打开），都没有时用主机的 `file-search` 按路径后缀在会话目录里查，再用 `workspace-search` 在本主机其他已登记工作空间里查（含 `.repo`；见主机服务说明 Session files 一节）：唯一一个直接打开，多个时在输入框上方列出供选择（另一个工作空间里的带工作空间名；第一项获得焦点，Esc 取消），都没有时说明「本主机的工作空间里都找不到 X」。在另一个工作空间里打开时，文件栏切到那个工作空间的目录（按它的 place id 读），顶部标明「来自工作空间 <名>」并给「回到会话目录」；那里的「插入草稿」写文件的绝对路径。打开、定位和高亮行号由「在文件浏览器里打开」完成（见「右侧栏」）。Android／iPhone 应用里同样打开文件栏（dev.30 M-NAV），返回键关闭文件栏回到回复。
- 预览（polyforge#286 dev.31 PREVIEW，`src/renderer/PreviewDialog.tsx`、`preview-link.ts`；主机侧见[主机服务说明](../workstation/service/README.md)的「预览」段）：主机里起的开发服务器经主机的 `/preview/<端口>/` 打开，浏览器、手机和 Mac 应用各走自己连主机的那条路（HTTPS 前端、对外访问的 ts.net 名、Mac 本机），先要登录主机。左侧栏「AIHub」下的「预览」（手机在抽屉里）弹出主机里正在监听、可以预览的端口（1024 以上；主机自身的服务端口、别的用户的进程不列）：端口、命令摘要、目录，「打开」在新标签页打开，「刷新」重读。回复里的 `/preview/<端口>/…`（正文、行内代码、链接）和开发服务器打印的 `http://localhost:<端口>/preview/<端口>/…` 都是这样的链接，会话规则让 agent 这样给链接；没带 base 的 `http://localhost:<端口>/` 不转。Mac 应用把预览开在自己的新窗口里（共享该主机的登录，不带应用桥，只在该主机的 `/preview/` 页面间跳转）；安卓应用把它交给 Chrome 的自定义标签页，那里要先另外登录一次主机（遗留）。
  开发服务器必须以 `/preview/<端口>/` 为 base：路径原样转发、不剥前缀，主机把 Host 和 Origin 改成 `localhost:<端口>`，开发服务器自己的本机检查照常通过。

  | 工具 | base 设置 |
  | --- | --- |
  | Vite | `vite --base /preview/5173/`（或配置里 `base`），热更新走同一路径（已实测） |
  | Next.js | `next.config` 的 `basePath: '/preview/3000'`（未实测） |
  | webpack-dev-server | `output.publicPath` 与 `devServer.devMiddleware.publicPath` 设为 `/preview/8080/`（未实测） |
  | Astro / SvelteKit | `base: '/preview/4321'` / `kit.paths.base: '/preview/5173'`（未实测） |
  | 设不了 base 的静态服务（`python3 -m http.server` 等） | 直接起打不开；把目录链到 `/preview/<端口>/` 下再起：`mkdir -p /tmp/site/preview && ln -s "$PWD" /tmp/site/preview/8000 && python3 -m http.server 8000 -d /tmp/site`（已实测） |
- Pi 的更早历史在滚近顶部时按游标自动加载（Pi Web 的预取），也可点「加载更早记录」。Claude 在桌面只显示最近历史，更早记录暂不可见（界面写明「更早记录暂不可见」）。Pi 在收到首条消息前可能没有持久历史。真实模型验收需要已授权的主机、有效模型凭据及可信 HTTPS。

## 远程主机

Mac 应用可以同时保存本机和多台远程主机。整个应用只有一个窗口：启动页和每台主机各是窗口里的一个页面（`src/main/host-stage.ts`），同一时刻只显示一个，切换主机不再开新窗口，全屏里切换也留在同一个空间。唯一另开的窗口是图片查看层的「打开原图」：主进程只放行本主机页面自己生成的同源 `blob:` 地址，在独立的小窗口里显示图片，这个窗口不运行脚本，也不能再打开或跳转到别处。

- 页面侧（新 Mac 应用的 `polyforgeClient.workstations`；旧应用和浏览器没有它，只显示当前主机，旧应用的设置 → 主机另有一行「更新 Polyforge Mac 应用后可添加和切换远程主机。」，这行与旧应用的识别在 v0.3.0 正式版发布时删除）：
  - 顶栏主机菜单：本机在前（提示「这台设备」），远程主机显示地址，当前项打勾，离线的标「离线」；打开菜单时重新探测各主机。选中另一台即在同一窗口里打开它（当前页面收起但保留）；第一次打开时新页面先在后台载入，载好才切过去，失败时原页面不动、用提示说明；主机拒绝已保存的密钥时打开 设置 › 主机 › 这台 Mac 保存的主机 里这台主机的页面，焦点在密钥框。
  - 「添加远程主机」对话框有两种方式。「新建 Docker 主机」：填名称、地址（协议、主机名与端口）、对外端口、数据目录（默认 `~/polyforge/data`）和工作空间目录（默认 `~/polyforge/workspace`，未手改前随数据目录变为同级的 `workspace`；主机以运行安装器的用户运行，与这个目录属谁无关）；密钥由应用生成、只在此处显示，已写进实时生成的安装命令（先下载安装包、解包，再以 `--key-stdin` 运行 `install-workstation.sh`），安装包来自分发频道上本包版本的签名安装包清单 `https://dl.polyforge.silgrid.ai/channels/dev/installer/manifest-<base.json 的版本>.json`（`installerSource()`，`src/main/installer-source.ts`：验签、`kind=installer`、版本一致、文件名 `polyforge-host-installer-v<版本>.tar.gz`、64 位 sha256、大小合理；取不到时不提供这种方式，取失败时下次再读）。命令先 `curl --proto '=https'` 下载到当前目录，再用 `sha256sum -c` 核对清单里的 sha256，通过才解包运行；安装器自己按安装包里的 `image.json` 下载并核对主机镜像，不再有 `--version`。dev.25 及更早的 Mac 应用给页面的安装包没有 sha256（还是旧服务器上要 `--version`、从 ghcr.io 拉镜像的那种），页面当作没有安装包、不显示「新建 Docker 主机」（`client-workstations.ts` `usableInstaller`）。只给安装命令的这一版表单只在没有 SSH 安装的旧版 Mac 应用（0.3.0 开发版）里出现，v0.3.0 正式版发布时删除；新应用走下文「经 SSH 安装」，命令收在「手动安装」里。「新建 Docker 主机」的地址可以是域名、IPv4 或 IPv6（访问地址和命令里写成 `[2001:db8::1]`）；协议选 HTTP 只能配 localhost、`*.localhost`、127.0.0.0/8 或 `[::1]`，其他地址提示「远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。」，因为安装器把发布在非回环地址上的主机只装成 HTTPS（dev.31）。「连接已有主机」只填名称、地址和密钥。粘贴带 `https://` 或 `http://` 的地址会自动选好协议；连接已有主机时普通 HTTP 任意地址都可以，对话框提示「HTTP 会明文传输密钥，只适合内网或 VPN。」。「测试」不保存；「添加并打开」由主进程复核、登录成功后才保存，并打开新主机。校验规则与安装命令在 `src/shared/workstation-install.ts`，文案集中在 `src/shared/workstation-copy.ts`。
  - 设置 › 主机 分两页（owner Q3，dev.30）。「此主机」：标题带连接状态徽标；「连接」节（远程主机为本设备上的名称、地址与密钥）、「版本」节（镜像版本与「检查镜像更新」、Bundle 版本与「检查 Bundle 更新」、「前往 Harness」——Harness 安装状态只在 Harness 页，S4；节标题右「刷新」重读镜像与主机设置）、资源上限、网络、安装参数、本机的数据与主机密钥、浏览器的「登录」节（「退出此浏览器」），最后是「危险操作」（当前远程主机的「从这台 Mac 移除」）。「这台 Mac 保存的主机」（只在有主机桥的 Mac 应用里出现）：列表（当前 / 在线 / 离线 / 地址不符 / 未检查），节标题右是「添加远程主机」；点当前主机回到「此主机」，点其他主机进入它的页面：标题右「打开主机」，页末「危险操作」里「从这台 Mac 移除」（二次确认，只删这台 Mac 上的地址和密钥，失败原因留在确认框里）。远程主机的名称、地址与密钥在页面上原地修改，没有编辑对话框：点值即可编辑，Enter 保存，Esc 或 × 撤销，焦点离开即取消；地址与密钥一起保存，密钥框显示「已配置」，留空沿用已保存的密钥。主进程先用新地址或密钥登录成功才保存，保存不打开主机；当前主机在同一地址换了密钥后重新登录，换了地址则由应用在新地址重新打开。当前主机若由「新建 Docker 主机」添加，另列「安装参数」（「数据目录（服务器上）」「工作空间目录（服务器上）」）和「复制重装命令」（运行时提示输入密钥）。
  - Mac 本机的设置 → 主机 → 此主机有「导出数据」：选文件夹后把本机的两个数据卷打包成一个 `polyforge-backup-<UTC 时间>.tar.gz`（0600），导出期间本机暂停，进度来自应用（检查、暂停、导出、恢复）；完成后提示文件路径，页面上留一行路径和「在访达中显示」；取消不提示，失败显示原因。备份含登录凭据和密钥，请妥善保管；恢复步骤见 [Kiri 说明](../workstation/kiri/README.md)。
  - Mac 本机的设置 → 主机 → 此主机还有「显示主机密钥」「复制主机密钥」：本机的主机密钥是应用自己生成的登录密码（`userData/kiri-workstation-secret`，即 `~/Library/Application Support/polyforge-client/`，0600，首字节 0 为格式），应用自动登录，平时看不到；要从浏览器或 Android 应用（经 Tailscale 或「对外访问」）登录本机时用它。两个按钮都先弹确认，写明拿到密钥的人都能登录这台 Mac 的主机页面。「显示」后是遮住的只读框，可切换显示/隐藏，旁边有「复制」；60 秒后或离开页面（切到别的设置页、关设置、页面被隐藏）自动收起。复制由主进程写剪贴板，页面提示「已复制，60 秒后清除剪贴板」；60 秒后、以及应用退出时，只有剪贴板里还是这把密钥才清掉。密钥只经本机页面专有的桥（`polyforgeLocalWorkstation.hostKey/copyHostKey`，IPC `local-workstation:host-key`/`copy-host-key`）给出：主进程只读读取这个文件（`storedHostKey`，从不新建：缺文件时新建的密钥不是正在运行的主机的密码），文件缺失时提示「密钥文件缺失，重启本机后再试」；只回答当前显示、正在运行的本机页面主框架（与导出数据同一条发送方规则，`src/main/local-host-key.ts`），远程主机页面和普通浏览器没有这个桥，主机的 HTTP 接口也不提供；不写日志。这里不能更换主机密钥。
- 存储（主进程，`userData` 下）：
  - 列表 `remote-workstations.json`（0600，schema 1）记录 id、名称、origin 和可选的安装参数，不含密钥；损坏时另存为 `remote-workstations.json.invalid-<时间>`，以空列表启动。
  - 密钥 `remote-workstation-keys/<id>`（目录 0700、文件 0600，1 字节格式号 0 加 UTF-8 密钥）；读取时检查不跟随符号链接、普通文件、属主和单一硬链接。不用钥匙串，也不用 safeStorage。孤儿密钥要等列表读取成功后才清理。
  - 上次所在的主机记在 `last-workstation`。
- 登录：主进程在每个 origin 专用的纯内存分区里用 Electron net 先 GET、再 POST `/api/web-auth`（带 Origin，走系统信任链；经 SSH 安装或连接的 HTTPS 主机另有经 SSH 取回的内部 CA，只在它自己的分区里受信任，设置 › 主机 › 这台 Mac 保存的主机 › <名字> › 网络 可「重新取回证书」），确认 `pi_web_session` 已写入后才显示页面。证书验证不过时，提示按情况指一条能走通的路：有保存的 SSH 目标就去「重新取回证书」；手动添加的先移除，再用「新建 Docker 主机」登录服务器后「直接连接」（不重装），或在系统中信任；还没保存的地址直接走后者（`src/main/remote-auth.ts` `tlsMessage`）。保存的 `http://` 地址收到 TLS 前端对明文请求的回答（400「Client sent an HTTP request to an HTTPS server.」，安装器已把它改成 HTTPS）时，提示「已改用 HTTPS」并指向「直接连接」（`fail.movedToHttps`）。登录 12 小时过期后，页面自动调用 `signInAgain()`，主进程用保存的密钥重新登录并刷新页面；仍被拒绝时页面打开 设置 › 主机 › 此主机，焦点在当前主机的密钥框。
- 本机的主机镜像（MACSPLIT，dev.31，`src/main/host-base.ts`）：应用不带镜像，首次启动从分发频道下载 `base/arm64`（签名指针 `base/arm64/manifest.json` 验签 → 按段 Range 下载到 `userData/host-base/<sha256>.part`，进度显示在启动页第 2 步「准备主机镜像」下 → 大小与 sha256 核对 → 改名为 `<sha256>.tar.zst`，再原子写 `base.json`），之后的启动直接用存下的镜像，不再联网读镜像；`start.mjs` 载入 Kiri 时再按 base.json 核一遍。启动分四步：准备运行环境 → 准备主机镜像 → 启动主机容器 → 打开主机界面。离线首次启动停在第 2 步，写「无法连接分发频道下载主机镜像（约 N MB）。首次启动需要联网（之后主机还要下载最新的 Bundle）：请连接网络后点「重试」，已下载的部分会接着下载；使用代理时请检查系统代理设置。」；频道没有 arm64 镜像、签名或清单不对、sha256 不符各有一句，都不使用下载的东西。存下的镜像低于应用要求的最低 base level（`kiri-pin.mjs` 的 `MIN_BASE_LEVEL`，现为 1）时，启动先弹原生对话框「本机镜像需要升级」（「取消」/「升级镜像」）；取消则不启动并写明原因。镜像下载走系统代理（Electron 的 `net.fetch`）。
- 窗口与启动：切到其他主机时原页面只收起，草稿、终端都在，本机容器继续运行；收起的页面全部保留，不自动关闭。收起的本机页面出错时只关闭这一页，本机继续运行，正在看的远程页面不受影响，再点「本机」重新打开。「检查主机更新…」（⌘⇧U）在显示本机时更新本机；显示远程主机时让那个页面打开版本弹层，只有页面声明支持（`polyforgeClient.onHostUpdateRequest`）时才可用，旧版主机页面和旧版应用里不可用。只有本机时直接启动本机；有上次的主机时直接进入它，打不开才在同一窗口显示启动页列表和原因。本机启动过程中启动页有「取消」，点了以后停止启动并清理，最后显示「本机已停止」；清理期间没有「取消」。菜单「设置…」（⌘,，dev.30 S5；macOS 在应用菜单，其他平台在「主机」菜单首项）让当前显示的主机页面打开设置（页面经 `polyforgeClient.onSettingsRequest` 声明支持；启动页在前或旧页面时显示启动页列表）。菜单「主机 › 主机列表」（原「连接设置」，不再占用 ⌘,）在同一窗口显示启动页列表，不停本机。显示主机时关闭窗口（⌘W、红灯）会关闭全部主机页面、停掉本机并在同一窗口回到启动页；在启动页再关闭才真正关闭窗口。停本机用 `docker stop --time 90`（`local-workstation.ts` `stopArgs`，CLI 最多等 120 s）：与 stage 0 的 85 s 停止宽限一致，内置 AIHub 和服务能正常收尾；所以退出应用最多要等约 90 s，期间启动页显示「正在停止主机…」。本机启动后若跑的是上一镜像（`start.mjs` 结果 `image` 为 `reverted`：本包自带的新镜像没能启动、已回到上一镜像；或 `held`：它上次失败过、这次直接用上一镜像），每次运行应用只弹一次原生提示「新版本无法启动，已回到上一版本」，正文请用户反馈。
- 移除远程主机只删除这台 Mac 上的列表项、密钥、SSH 目标、页面和分区数据，不连服务器，服务器上的主机容器和数据都不受影响，主机离线时照样能移除。两个入口：
  - 「这台 Mac 保存的主机」里其他主机的页面：「危险操作」里「从这台 Mac 移除」+ 二次确认（`workstations.remove`；当前显示的主机会被拒绝）。
  - 「此主机」页末「危险操作」的「从这台 Mac 移除」（owner 2026-12-02，dev.30 K4）：只在当前显示的是远程主机、应用有本机、并且应用支持 `workstations.removeCurrent` 时出现；本机永远没有这个按钮。二次确认写明「只删这台 Mac 上的地址和密钥，服务器数据不动。」和「会先切到本机再删，以后可重新添加。」。确认后主进程（`src/main/index.ts` `removeShown`）先像主机菜单里点「本机」一样切到本机：本机在运行就直接显示（有保留的页面就用它，不重启、不刷新）；本机没运行就在同一窗口显示启动页和启动进度。等本机页面真正显示出来，才删除记录、密钥和 SSH 目标，然后关掉被移除主机的页面。切换期间确认框保持打开（按钮忙碌），行下写「正在切换到本机…」，主机菜单也不能切到别的主机。切换失败时什么都不删：可能是本机正忙、启动失败、页面载入失败，也可能是其间打开了别的主机、回到启动页、关掉了窗口或退出了应用。原因显示在确认框里（「没能切换到本机，「X」没有移除：…」；框已关则弹提示），启动失败时启动页上也有。本机页面载入失败时，应用会照常回到启动页（和其他打不开本机的情况一样），远程页面也跟着关闭，记录仍在启动页列表里。没有本机的应用（Linux、Intel Mac）和 dev.25 及更早的 Mac 应用不显示这个按钮，要移除当前主机得先切到别的主机，再从「这台 Mac 保存的主机」移除。普通浏览器也没有这个按钮：浏览器打开的就是主机自己的网页，本地不保存任何主机记录（只有登录 Cookie），所以没有可删的东西，也没有本机可切；想断开就用「退出此浏览器」。单窗口下每台主机只有一个页面（见上文），所以不会留下这台主机的其他页面；别的设备或浏览器标签页里打开的这台主机不受影响。
- 风险（各一行）：普通 HTTP 会明文传输密钥和 Cookie，只适合内网或 VPN；远程密钥以 0600 明文文件放在 `userData`，Time Machine 备份里也有；每个主机页面都拿得到这套桥，被篡改的远程 Bundle 可以列出其他主机的名称和地址、触发打开或添加，但读不到密钥；收起的主机页面一直占用内存并保持事件流；安装命令里的密钥会留在远程机器的 shell 历史里。

### 经 SSH 安装（Mac 应用）

页面经 `polyforgeClient.remoteInstall`（类型和通道在 `src/shared/client-app-bridge.ts`）让主进程登录 Linux 服务器、预检、按需安装 Docker、安装主机，或直接连接服务器上已有的主机。页面只传结构化参数；远程脚本由主进程用 `src/shared/workstation-install.ts` 和 `src/main/remote-install.ts` 里的函数拼出，入参用同一套规则再查一遍。第一期只支持以 root 登录。

- SSH 库是 ssh2，只用纯 JavaScript：主进程第一次用到时才加载（单独的分块）；它的两个可选原生模块（`cpu-features`、`sshcrypto.node`）都在 try/catch 里，打包后找不到就回到 Node 自带的加密，安装包里没有 `.node` 文件（`test:desktop` 检查）。
- 应用密钥：`userData/ssh/`（0700）下的 `id_ed25519`（OpenSSH 格式、无口令，由应用用 Node 的加密生成）和 `id_ed25519.pub`，都是 0600，所有服务器共用一把。读不出时另存为 `id_ed25519.invalid-<时间>` 并重新生成，页面提示要重新加到服务器。两种登录方式：把公钥手动加进服务器（页面给出一行追加命令）；或者用密码登录一次（密码不保存、不记日志），主进程随即幂等地把公钥追加进 `/root/.ssh/authorized_keys`（目录 700、文件 600，有 `restorecon` 时恢复 SELinux 标签），再用公钥重新登录确认。
- 服务器指纹：只用应用自己的 `userData/ssh/known_hosts`（OpenSSH 格式，0600，端口不是 22 时写成 `[主机]:端口`），不读不写 `~/.ssh/known_hosts`。没见过的服务器先返回 `host-unknown` 和指纹，用户确认后带上指纹重连，密钥交换通过后立刻记住。指纹变了返回 `host-changed`，带新旧两个指纹，用户勾选核对后带 `replace` 才替换。已记住的服务器优先协商同一种主机密钥算法。
- 每次请求都用应用公钥重新登录，用完就断；会话只记服务器地址和预检结果，绑定发起的页面，安装或直接连接成功后自动结束。`identity`、`targets` 任何主机页面都能调，其余只有当前显示的页面能调；页面关闭或刷新时，它发起的安装会收到 Ctrl-C。
- 关闭「添加远程主机」（×、Esc、「取消」，随时都能点，owner 2026-12-03）：还在进行的登录、预检、测试或添加会被放弃。页面给每次登录、测试、添加带一个 `attempt` 编号；关闭时主进程立刻断开对应的连接：`remoteInstall.close(会话)` 断开会话上正在跑的请求的 SSH 连接，`close(attempt)` 断开还没登录完的连接，`workstations.abort(attempt)` 中止发往主机的 HTTP 请求。这些请求都以 `cancelled` 结束，主进程里不留连接，再打开对话框是全新状态。添加在保存之前被放弃就什么都不存，已经开始保存的照常完成。服务器上已经启动的只读查询会在连接断开后自行结束。正在运行的安装或 Docker 安装先弹确认，确认后发 Ctrl-C 再关闭。
- 预检：第一项是 `id -u` 必须为 0，不是 root 就只返回这一项。其余是系统与架构、bash 4、基础命令、Docker（Podman、snap、rootless 都拦下）、Docker 服务、引擎架构、Compose v2、端口、磁盘、目录属主、容器用户（「容器用户：root（与 SSH 登录用户一致）」：主机以运行安装器的 SSH 登录用户运行，与工作空间目录属谁无关；`station/` 属别的用户时注明将改属）、能否访问下载站（对安装包做一次 `curl --proto =https -r 0-0`；主机镜像和 Caddy 镜像也从同一个下载站来，不再探测 ghcr.io 和 Docker Hub）、SELinux 和 cgroup，同时列出服务器上已有的 Polyforge 主机。没有 Docker 时，依赖 Docker 的项不返回，并按发行版和 systemd 给出能否自动安装。
- 自动安装 Docker：只在预检确认没有 Docker 且支持自动安装时执行，运行的正是页面预览给用户确认过的 `dockerInstallScript`（先写 `/etc/docker/daemon.json`：data-root、json-file 日志 10m × 3，再跑 get.docker.com）。服务器上已有 Docker 时一概不动（`docker-present`）。
- 安装主机：服务器自己用 curl 下载安装包（只走 https）并用 `sha256sum -c` 核对，不符就停在下载阶段、不运行安装器；安装器的进度行（`Checking/Downloading/Loading the …`、`Copying the old volumes …`、`Starting the host (…`、`The host did not become healthy on the new image …`、`Starting the built-in AIHub...`，见 `workstation/README.md` 的 SSH 输出约定）在「安装」阶段显示为阶段条下的一行中文（`installerProgress`）；安装器退出码 10（新镜像没通过健康检查、已回到上一镜像）显示「新的主机镜像没能启动，主机已回到上一镜像继续运行，数据未受影响。可以直接连接这台主机；请把这个情况反馈给我们。」；密钥要等脚本输出 `install` 阶段标记后才写进 stdin，不进 argv、不分配 tty；输出按行去掉转义序列、遮住密钥，每 100 ms 推给发起的页面。取消时对远端进程组发 `kill -INT`（等于按 Ctrl-C）；如果这次安装开始前服务器上没有它的 Compose 项目，安装器退出后再删掉这个项目的容器、网络和卷，数据目录和工作区目录不动；原来就有的项目（重装、升级）不清理。安装器成功并报出同一地址后，发 `verify`、`open` 两个阶段，调用 `addHost` 添加并打开（主机列表只存五个安装字段，CPU、内存上限在主机的 Compose 配置里，内置 AIHub 的开关在主机的数据目录里）；Mac 连不上时再在服务器本机探测一次，区分「放行端口」和「主机没有响应」。
- 内置 AIHub：表单在资源上限下面有「同时启动内置 AIHub」，默认不勾。勾选后 `InstallPlan.aihub` 为 `true`，预检的资源汇总写明「内置 AIHub：安装后启动」，安装器带 `--aihub`，「手动安装」的命令也带 `--aihub`（不带 `--aihub-owner`，管理员是服务器上的主机用户）。主进程只在 `aihub` 恰好是 `true` 时才传 `--aihub`。每次安装主机都把这台 Mac 的账户作为 `--aihub-owner` 传入：`src/main/mac-owner.ts` 取 `/usr/bin/id -F` 的全名，取不到或安装器不接受时用登录名，登录名也不行就不传。安装日志里的 `AIHub: failed <代码>` 显示为警告（`role=status`，不是错误），句子取自 `src/shared/bundle-update-reasons.ts` 的 `aihubReason`，并提示可以稍后在 设置 → AIHub 中启动。这时主进程只添加主机、不切过去（`addHost(…, { open: false })`，已保存的同一地址则 `updateHost(…, { open: false })`），向导停在「⑤完成」，显示「主机已添加，没有自动打开。」、原因和「打开主机」按钮（`workstations.open(id)`）；没勾、或 `AIHub: running` 时照旧自动切到新主机、对话框随即关闭。勾了却在安装器结束（有 `Resources:` 行）时没有 `AIHub:` 行，说明是不认识 `aihub` 字段的旧版 Mac 应用（dev.22–dev.24）：页面提示到主机的设置里启动。旧应用加载新页面时会忽略这个字段，照常安装。这条提示在 v0.3.0 正式版发布时删除。
- 已有主机：从 `pf-station-<24 位十六进制>` 项目的 station 容器识别，列出地址、数据目录、版本与本应用的比较、运行状态和资源上限，检测时不读密钥。「直接连接」在主进程里经 SSH 读出容器的 `PF_STATION_PASSWORD`，交给 `addHost`（已添加的同一地址改为 `update` 换密钥；保存的是同主机同端口的 `http://`、服务器上已是 `https://` 时，那一条连同 CA 改到新地址，不另加一条，列表里也标「已保存」）；密钥不进页面、不进日志。「保留数据并升级」用 `{kind:'keep'}` 把同一把密钥交给安装器，非回环地址上的 HTTP 主机这时改用 HTTPS 重装。
- 添加或连接成功后，SSH 目标记在 `userData/ssh/targets.json`（按主机 id，0600），供设置里调整资源上限。移除主机时一并删掉。
- 资源上限（设置 › 主机 › 此主机，和「这台 Mac 保存的主机」里那台的页面都有）：只对记了 SSH 目标的远程主机显示（手动添加的没有）。页面用应用公钥登录、读出 station 容器的上限和服务器总量、再退出；CPU 与内存原地修改，校验与「添加远程主机」相同（整数核 1 到服务器核数，内存 2048 MiB 到服务器内存，留空为服务器的 70%）。Enter 先弹确认，写明实际会发生什么，确认后再登录一次，`updateResources` 在服务器上执行 `docker update --cpus N --memory Mm --memory-swap Mm`，读回新值后退出。`docker update` 不重建也不重启容器，新上限立即生效，会话和终端不受影响；但新的内存上限低于主机当前用量时，内核会结束容器里的进程，容器随即退出并按 `restart: unless-stopped` 重启，进行中的会话和终端会中断，所以调低内存时确认框会写明这一点（用自己起的探针容器在 cgroup v2 + Docker 29 上实测过）。新值记在容器的 HostConfig 里，容器重启、服务器重启后仍在；`install.override.yaml` 不改，之后不带 `--cpus`/`--memory` 重装或升级时安装器沿用容器现值（见 workstation/README.md「资源上限」）。失败时显示原因（服务器命令的最后一行），「详情」里是服务器输出的最后 20 行并可「复制」，改动留在框里可再按 Enter；连接中途断开时说明不确定是否已生效。本机（Kiri）的上限在本机自己的页面里改，重启本机生效，见 [Kiri 说明](../workstation/kiri/README.md#资源上限)。
### 远程主机自动改用 HTTPS

dev.31 起，安装器把发布在非回环地址上的主机只装成 HTTPS（Caddy 前端，独立容器），`--upgrade` 会把这样的旧 HTTP 安装改成同主机、同端口的 HTTPS（`apps/workstation/README.md`「升级与回退」）。Mac 应用这样跟上：

- 经 SSH 的镜像升级任务（上文「镜像版本」）：保存的地址是 `http://` 时，任务结束后（退出码 0 或 10 都算，取消的不算）主进程再用 SSH 目标登录一次，按数据目录找到这台主机的 station，读它现在的 `PF_STATION_ORIGIN`。是同主机同端口的 `https://`（`httpsMove`，`src/shared/workstation-install.ts`）就读 Caddy 的内部 CA（`caScript`，最多三次），交给 `updateHost`：先在新地址、带这张 CA 登录校验，再保存新地址和 CA（安装参数保留、协议改为 https，`src/main/remote-workstations.ts`），这台主机正在显示时在新地址重新打开页面，旧分区清掉。结果在任务的 `moved` 里（`{ origin, error? }`），页面据此写一行；不用用户操作。
- 没存 SSH 目标的主机（手动添加的）：在服务器上手动升级后，旧的 `http://` 地址打不开，登录失败提示「已改用 HTTPS」；在「添加远程主机 › 新建 Docker 主机」里登录这台服务器，在已有主机里选「直接连接」（不重装），应用读出密钥和 CA，把保存的那条改到新地址。「镜像版本」行的手动命令下方事先就写明这些。
- 回退：dev.30 的 Mac 应用读得懂改过的列表（https 地址、`ca`、`install.scheme` 为 https 都是 dev.30 已有的写法）；dev.30 的安装器 `--upgrade` 沿用 `https` 的 origin。

- 风险（一行）：Mac 上保存的是能以 root 登录服务器的私钥（0600 明文，Time Machine 备份里也有），每个主机页面都能借它在信任它的服务器上触发安装或改资源上限，但拿不到私钥和主机密钥，也不能执行任意命令。

## 右侧栏

顶栏右侧的图标切换四个大类（工单、团队消息、文件、终端），再点一次收起。每个大类有自己的一排标签，就是右侧栏的 header；它和左侧会话标签栏同高，都用 `--shell-tabs-height`（32px，触屏 42px）。标签排可横向滚动，竖向滚轮也会转成横向；当前标签会自动滚进可见区。键盘操作与左侧标签相同：←/→/Home/End 切换，Delete 关闭可关闭的标签。header 右端是本类的按钮（如刷新）和「收起」。通用组件是 `SidePanelTabs.tsx`。

右侧栏左边缘可拖动（或聚焦后用 ←/→/Home/End）调整宽度（`sidebar-width.ts`，owner 2026-12-04）：最窄 280px；最宽是视口宽度的 60%，同时中间会话区至少留 340px（视口 − 左栏 − 5px 拖动条 − 340px），两者取小。没拖动过时的默认宽度（owner 2026-12-04，所有大类共用）要能放下文件栏的两栏：视口的 36%，至少 560px（两栏阈值 520px 再留 40px），不超过上面的最宽值——1280、1440 为 560px，1920 为 691px，2560 为 922px；窗口窄到最宽值不足 520px 时（约 1049px 以下，如 1024 为 495px）就按最宽值打开，文件栏为单栏。拖动过的宽度保存在 client-state 的 `rightSidebarWidth`，优先于默认值；超出当前窗口的上限时按上限显示。窗口不超过 1000px 时右侧栏浮在会话上方，宽度固定（最宽 460px，手机为全宽），不能拖动。

- 工单：固定两个标签，「进行中的工单」和「进行中的任务」，各带数量。两个数量在打开工单栏时各读一次，不轮询；刷新按钮只重读当前标签。任务列表来自 `GET /api/polyforge/tasks`，不带 `workspace` 参数，所以包含主机上登记的全部工作空间。列表只显示 `running` 的任务，行内是标题、项目、模型和已运行时长。点开一行显示任务编号、项目、AIHub、模型、开始时间和报告摘要（`report_tail`）；「在任务页查看」跳到工单页的「任务」分段，并选中这项任务。
- 文件：像 IDE 一样左边是文件树、右边是打开的文件（`FileExplorer.tsx`，布局规则在 `file-ide-layout.ts`）。
  - 两栏：文件栏本身至少 520px 宽（文件树最窄 160px + 文件最窄 360px：文件视图工具条的按钮约 210px，另留约 40 列代码），且窗口宽于 700px 时，左栏是文件树，有自己的标题行（会话目录名，提示里是完整路径）和「隐藏文件树」；右栏是文件标签条和文件视图，标签条右端是「刷新文件」「收起」，文件树隐藏时这里多一个「显示文件树」。两栏之间的分隔可拖动（或聚焦后 ←/→ 每次 16px、Home/End 到最窄/最宽）：文件树默认占文件栏的 30%（160–280px），最宽到文件只剩 360px。文件树宽度和是否隐藏存在 client-state 的 `fileTreeWidth`、`fileTreeHidden`（各会话共用）。当前文件在树中高亮（`aria-current`）。没有打开文件时右栏提示「在左侧文件树中选择文件。」。
  - 单栏：文件栏窄于 520px（拖窄了、窗口约 1049px 以下、窗口不超过 1000px 时的浮层）或手机宽度（≤700px）时保持原样：最左是固定的文件树标签，显示会话目录名，提示里是完整路径；后面是打开的文件。宽窄变化时（拖动右侧栏、改变窗口）两种布局自动切换，打开的标签、展开的目录与高亮都不变；单栏时选中的是文件树标签、切到两栏时右栏显示最近看过的文件。
  - 在文件浏览器里打开（`open-in-files.ts`，接口冻结在 lanes/D29/FILEIDE/interface.md）：页面任意处可经 `useOpenInFiles()` 调用 `openInFiles({ sessionId, path, line?, column? })`。路径相对会话目录，或是会话目录内的绝对路径。先向主机确认（读 `file-download` 的 1 个字节判断文件，404 时再列目录判断目录），确认前界面不变；失败只返回原因和可显示的中文说明（不在窗格中的会话、会话目录之外、无法识别的路径、找不到、无权读取、主机暂时无法读取），由调用方决定是否提示。成功时选中显示该会话的窗格，打开「文件」，展开到它的各级目录并把树滚到该行，打开或切到它的标签；给了行号时滚到该行并高亮（代码行号加粗，Markdown／JSON／SVG 切到「源码」，纯文本整行底色），行号超出时在文件顶部说明。目录只展开并定位，不开标签。Android／iPhone 应用里相同。
  - 文件树（两种布局相同）：行高 24px（紧凑列表 22px），行间无间隙。每级缩进 14px，每级有一条参考线。图标按类型分为文件夹、文件、Markdown、代码、JSON、图片、配置，都是单色线框。树从会话目录的内容开始，会话目录本身始终展开。header 的「刷新文件」重读已展开的目录和当前打开的文件（读到前保留原内容）；面板收起再打开不会自动重读。目录读不到时用中文说明（目录不存在、无权读取、主机暂时无法读取），与文件视图一致。
  - 文件标签：点文件会打开它的标签并切过去；已经打开的文件只切换。同名文件在标签上补上一级目录（`README.md · docs`）。标签可用 ×、鼠标中键或 Delete 关闭。每个会话最多 10 个文件标签，打开第 11 个时，自动关闭最久没看的那个（当前标签和有未保存改动的标签都不会被关；10 个都有未保存改动时不打开新文件，用提示说明），并用读屏提示告知。每个会话的已打开文件和当前标签存在 client-state 的 `fileTabs` 里，刷新后恢复；内容在标签显示时重新读取。换会话就换成那个会话的标签。
  - 下载：文件行末尾有下载按钮（桌面在指针移上或键盘聚焦时出现，触屏和窄屏一直显示，窄屏 36×36），打开的文件工具条上有「下载」，任何大小、任何类型的文件都能下载，目录没有这个按钮。`file-download.ts` 先带登录续期读 1 个字节（`Range: bytes=0-0`），主机拒绝就在面板底部用中文说明（文件不存在或已被移走、无权读取、文件正在被改动、主机暂时无法读取、无法连接主机），可关闭；通过后用隐藏的链接交给浏览器下载，进度、暂停和断点续传（按字节范围）都是浏览器的，手机浏览器和主屏幕网页应用相同。Mac 应用里由主进程接管（`src/main/host-downloads.ts`）：只放行本主机页面对本主机 `file-download` 路由的下载（重定向链上每一跳都要符合），以及本主机页面自己生成的图片（同源 `blob:`、类型为 PNG/JPEG/GIF/WebP/SVG：图片查看层的「下载」与会话里 svg / mermaid 图标题栏的「SVG」），其余下载照旧一律拒绝；弹系统保存面板、默认位置是「下载」文件夹，下载中窗口（Dock 图标）显示进度，完成后 Dock 的「下载」堆栈跳一下，中断时弹窗说明。页面上所有保存（这里的「下载」、图片查看层的「下载」、图的「SVG」、迁移的导出工具）都经 `src/renderer/save-file.ts`：手机 App 的桥有 `saveFile`（dev.30 起）时交给 App——安卓存进「下载」并在底部提示「已存到「下载」 · 文件名」和「打开」，iPhone 弹系统分享面板；App 报的失败照样在原处用中文说明，关掉分享面板不提示；没有 `saveFile` 时（浏览器、Mac 应用、旧版手机 App）照旧用隐藏链接。终端「粘贴」在有 `readClipboard` 的手机 App 里经 App 读剪贴板。接口见[主机服务说明](../workstation/service/README.md)的 Session files 一节。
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
    - 编辑器（`FileEditor.tsx`，样式 `file-edit.css`）：透明的 textarea 叠在同字体、同行高、同内边距的高亮层上（做法同 pi-web `FileEditorOverlay`，不加依赖），高亮用 `code-highlight.ts` 的 `useLiveHighlight`：语法加载后在渲染时同步高亮，打字时高亮层与文字始终对齐；超过 1,000 行或 10 万字符时不高亮。左侧行号栏随内容增减，聚焦时行号栏右边线变蓝。不自动换行；编辑器和最长的行一样宽、和文件视图一样高，滚动由文件视图负责，光标移动时自动滚到可见处，行号栏横向滚动时保持在左边。聚焦和光标移动带出的滚动都不会把正文停在行号栏下面：编辑器把文件视图的 `scroll-padding-inline-start` 设成行号栏宽度（随位数、字号变化，卸载时去掉）。手机（≤700px）上字号 16px、行高 22px，聚焦不缩放，同样不折行。
    - 按键：Tab 缩进、Shift+Tab 减少缩进（选中多行时整行处理），缩进单位按文件打开时的内容判断（以制表符缩进的文件、Makefile、Go 用制表符，否则取最常见的空格步长，默认 4）；回车保留上一行的缩进；先按 Esc 再按 Tab 离开编辑区，再按一次 Esc 交给面板（收起）。撤销 / 重做用浏览器自己的（Ctrl/⌘+Z、Shift+Ctrl/⌘+Z、Ctrl+Y）：缩进和回车都经 `execCommand('insertText')` 写入，算一步撤销；标签切走再回来是新的编辑器，撤销记录从头开始。
    - 换行符：textarea 只有 LF，所以 CRLF 文件按 LF 编辑、保存时换回 CRLF；CRLF 与 LF 混用的文件只读。文件开头的 BOM 原样保留。
    - 保存：Ctrl/⌘+S（焦点在文件栏任意处，包括标签和文件树）或「保存」。保存带上打开时读到的版本（`PUT file-text`，`If-Match`）；主机发现文件已被别处（AI、终端）改过就拒绝，文件视图顶部显示「文件已在别处改动」和两个选择：「重新载入」丢掉这里的改动、读入现在的文件；「仍然覆盖」用 `If-Match: *` 写入。保存中继续打字的内容保存后仍算未保存。其他失败（文件已不存在、超过 256 KB、无权改写、会话只读、主机维护中等）在顶部用中文说明，改动保留。
    - 未保存的改动：文件视图的路径前和文件标签上各有一个蓝点（标签的读屏名称带「未保存」）。改动按会话、按文件留在页面里（`file-edit.ts`）：切标签、收起文件栏、换会话或窗格都不会丢；换走时用提示告知「某目录里有 N 个文件的改动未保存」，回到该会话时标签带着蓝点回来（client-state 已不记得的标签会补回）。关闭有未保存改动的标签先问「保存 / 不保存 / 取消」；关页面、刷新或跳到别的地址时浏览器先确认（`beforeunload`，只在有未保存改动时挂上）；Mac 应用里由主进程弹窗问「离开 / 留下」（`src/main/index.ts` 的 `will-prevent-unload`）。
    - 只读并写明原因：超过 256 KB（只拿到前 256 KB）、主机不能改写（无写入权限、文件有其他硬链接、会话所在的工作空间已删除）、换行符混用。二进制、图片照旧只显示。主机预览没有版本时（不支持编辑的主机）照旧只读、不加说明。
    - 「在文件浏览器里打开」带行号时，编辑器里同样给该行加底色、行号加粗，并滚到该行。
    - 暂不支持：新建、重命名、删除文件，多光标，查找替换。
  - 读取与保存接口：`GET /api/sessions/<id>/files`、`file-preview`、`file-image`、`file-download` 和 `PUT /api/sessions/<id>/file-text`，见[主机服务说明](../workstation/service/README.md)。
- 终端（dev.30 前叫 Shell）：每个终端一个标签「终端 N」（编号只增不减），标签上的圆点表示连接中（含重新连接中）、运行中、已退出或出错，提示里是主机名、起始目录和状态。
  - 第一次打开终端栏时自动在主目录（HOME）启动「终端 1」。header 的「+」在主目录新建终端；「+」旁的下拉菜单有「在主目录新建终端」和「在会话目录新建终端」（当前会话的目录，没有打开会话时不可用）。
  - 每个页面最多 4 个终端，满了「+」置灰；整台主机最多 8 个（含其他页面和登录），超出时显示主机的说明。
  - 一次输入（如一次粘贴）整段发送或整段不发送：超过 64 KB 时提示「一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。」；等待发送的输入已满时提示「终端输入队列已满，此次输入未发送。」，队列排空或下一次输入被接受后提示消失。
  - App 按主机连接挂载终端栏，只在换主机或关闭页面时卸载：切到别的大类、收起右侧栏或换会话时，终端继续运行。每个终端常驻，非当前的标签只是隐藏。
  - 标签的 ×（或 Delete、鼠标中键）关闭标签并结束其中的进程（重新连接中的也立即结束）。终端退出后标签保留，显示原因和「重新启动」（在原目录换一个新终端）。关掉最后一个标签后不会自动新建，显示「新建终端」。
  - 断流（网络抖动、电脑睡眠）不结束终端：主机让它继续运行并保留最近 1 MiB 输出，最多 30 分钟（桌面与手机相同；workstation/service/README.md「Event stream」）。终端面板只把标签标成「正在重新连接」，断线由页面顶部的连接状态条显示（其「立即重试」立即重新接回），输入暂停，按 0.25/1/2/4/8 秒、之后每 10 秒重试，接回后补上断开期间的输出再继续；超出 1 MiB 的部分显示一行「[更早的输出超出主机缓冲，未能恢复]」。断流时正在发送的那次输入会丢失。超过 30 分钟、主机重启或主机已结束它时显示「终端已结束：主机已重启，或断开超过 30 分钟。」和「重新启动」。
  - 刷新页面（或断开后重新连接同一主机）时，运行中的终端标签记在这个浏览器标签的 sessionStorage 里（按主机名），终端栏把它们接回来、重放主机保留的输出，不新建终端；新开的窗口不接回。同一终端同时只属于一个页面：另一个页面接回后，原页面的标签显示「终端已在另一个页面接回。」。关掉浏览器标签或窗口时终端不会立即结束，30 分钟内没人接回才由主机结束。
  - 手机上（`usePhone`：手机 App，或宽 ≤700px 的触屏浏览器；桌面不变，`mobile-terminal.spec.ts`）：
    - 标签栏高 44px，右侧多「A−」「A+」：只改这个面板的终端字号（10–20px），不写进设置；状态行显示「字号 N · 约 M 列」。
    - 终端下方是状态行和按键条：Esc、Tab、Ctrl、Alt、↑↓←→、`|` `~` `/` `-`、「粘贴」，末尾固定「收起键盘 / 打开键盘」。Ctrl、Alt 是粘滞键：按一下高亮，状态行显示「Ctrl 已按下，作用于下一个键」，只作用于下一个键（按键条的键、键盘按键、输入法上屏的字；输入法正在组字时，第一个字母立刻按组合键发出，上屏时去掉这个字母），再按一下取消；发出后状态行显示「已发送 Ctrl+C」。方向键按终端的光标键模式发送（less、vim 里是 `ESC O A`）。字节与按住修饰键时 xterm 发的相同（`terminal-keys.ts`）。
    - 按键条、菜单和 A−/A+ 的按钮按下时不抢焦点，软键盘不会因此收起或弹出。
    - 长按终端（500ms、移动不超过 8px）在手指处弹出菜单：复制（未选中时置灰）、粘贴、全选、复制全部可见内容（手指拖不出选区，用它复制屏上的行）、清屏；菜单不抢焦点，点菜单外关闭，返回键先关菜单。长按松手时浏览器补发的鼠标事件被吞掉，不会清掉选区。
    - 「粘贴」经手机 App 的 `readClipboard` 读系统剪贴板（App 不允许页面自己读）；没有它时用浏览器的读取；都读不到时提示「无法读取剪贴板，请用输入法自带的剪贴板粘贴。」。
    - 软键盘弹起或收起只改变终端行数，选区保留（xterm 本会在行数变化时清掉选区）；双击选中一个词后，xterm 写进隐藏输入框的选中文字立即清掉，下一个用输入法组字的词不再丢失（M-SPIKE 缺陷 A、B）。
    - 断流时终端上方显示「已断开 · 30 分钟内重新连上可接着用」和「重新连接」（与连接状态条的「立即重试」相同，立即重试所有断开的连接）。
  - 命令以主机账户的权限运行。主机侧的路由与限制见[主机服务说明](../workstation/service/README.md)的 Event stream 一节。
- 团队消息：不分标签，header 保留标题，高度相同。页面可见时每 15 秒在原处重读一次会话列表（未读数随之更新）和打开的对话，页面重新显示时立即重读；后台重读失败时保留已显示的内容。

## 工作流

左侧栏「工单」「记忆」下的「工作流」（`WorkflowsView.tsx` 与 `workflow-*.tsx`，路由见 [主机服务说明](../workstation/service/README.md) 的工作流段；dev.31 起接 AIHub 的公共工作流）按所选工作空间分组列出：「内置 · 只读」（随主机发布）、「本项目已安装」（该工作空间映射的每个项目装了哪个公共工作流的哪一版，标「有新版本 vM」「作者已删除，不再更新」；映射了多个 AIHub 时组标题带 AIHub 名）、「公共目录」（每个 AIHub 一组，组内按范围分「全局」与「本项目 · P」（项目工作流只有该项目成员看得到）；AIHub 版本过旧不支持公共工作流时写明原因，发布与安装置灰）、「本地 · 仅本主机」（工作空间里手工维护的 `.polyforge/workflows/<名>/`，只有映射该工作空间的主机能跑）、「草稿」，作者删除的公共工作流折叠在底部「已删除（N）」。可按名称、描述和步骤 id 搜索；行上写步数和状态（校验失败、被内置遮蔽、我发布的、有未发布草稿；草稿的头版本就是它上次发布的版本时不算未发布）。选中后右侧是只读详情：验收/独占/回退上限/落地锁徽标、步骤图（前进轨、仅回退轨、门禁回退虚线、落地锁底色、人工确认点与可人工合并标记）、步骤表（Skill 与定义是否回落内置 `_shared`、门禁与回退目标、能力档→本机生效模型及来源、预算、标记、资源与 AIHub 授权）、校验结果和文档（README 与每步定义、Skill）。内置工作流有「克隆」（草稿记下派生来源，首次发布时带上）；本地工作流只读，有「复制为草稿」（可以用原名，发布即进入 AIHub，这就是把本地工作流搬上 AIHub 的方式），页面不再编辑或删除它；公共工作流的详情写范围（全局或项目 P）、发布者、版本和派生来源，列出本工作空间哪些项目装了哪一版，有「克隆」、「编辑新版本」（仅原发布者：以同名草稿接着发新版本）、「改为全局…」（仅原发布者、项目工作流；只能放宽，不能改回）、「安装到项目…」（项目工作流只能装到它自己的项目）和「删除…」（原发布者、管理员，项目工作流还有该项目的维护者可见，输入名字确认；删除后版本都保留、仍可查看和克隆，已钉住它的工单照跑）。

「新建工作流」从空白、克隆内置工作流、复制本地工作流或某个公共工作流（同名＝接着发新版本，仅原发布者；换名＝克隆）开始一个草稿；起点的步骤权限比默认宽松时（`access`，OD-AM15）先列出放宽项，确认后才建。编辑页左边是与 AI 的对话（草稿专属的 workflow-author 会话，用常规会话组件 `SessionPanel` 显示，没有「新会话」入口；主机的会话列表不列它，所以每次连接先由会话桥向主机取这个草稿的会话（`authorSession`，即 `POST /api/sessions {kind:'workflow-author', draftId}`，第一次时主机新建），取不到时写明原因并可「重试」；输入框里没发出的话像会话标签页一样由页面按会话保留，离开编辑页再回来还在），右边是该版本的步骤图（点步骤打开检查器）和「改动」（对比上次发布的版本或上一版本）、「校验」（含最近一次被拒修改的原因）、「测试案例」（运行模拟、场景列表、泳道时间线，并在步骤图上高亮经过的步骤、回退与人工点）、「文档」、「手动编辑」（与 AI 的修改同一通道，保存时先校验，通过才成为新版本）。AI 或手动修改后主机推送的事件让右侧即时重读。对话里 AI 的每次修改显示为「补丁 rev N → N+1」卡片（`workflow-patch.tsx`，经 `SessionTools.tsx` 的 `ToolCardContext` 挂入，只有编辑页提供，其他会话照常显示工具卡）：摘要写改了哪些步骤、哪些键和几个文件，展开看差异，点步骤在步骤图里打开它；被拒的修改写明 rev 未变和原因。「发布到 AIHub…」打开发布审阅（`workflow-publish.tsx`）：映射多个 AIHub 时先选目标；新的工作流选范围，默认本工作空间在该 AIHub 上的项目（发布即安装到该项目），要发全局须明确改选；新版本沿用原范围；主机重新校验后写明是新的公共工作流 v1 还是「新版本 vM，基于 vN」（乐观锁），给出对 vN 的完整改动、校验结果、模拟摘要、比默认宽松的步骤权限和需要逐项确认的项（每个 `scripts/*.py` 全文红框显示、每个高风险键一行），全部勾选并确认「已审阅」才能发布；审阅期间内容变了或 AIHub 上出现了新版本，主机退回新的预览，需重新审阅。发布不改动工作空间，也不改动任何项目：项目安装或升级后新工单才用它。窄于 900px 的窗口（桌面窄窗、平板）照样编辑，改为单栏：对话在上、可收起，预览在下。手机（手机 App，或 700px 以内的触屏浏览器，`onPhone`）只能浏览列表、详情、版本和草稿，不能新建、克隆、编辑、发布、安装、删除。

公共工作流的详情里有「历史版本」（`workflow-history.tsx`，读 AIHub 的版本）：每个版本可查看文件、与最新版本比较，「从此版本克隆…」用该版本新建草稿。「安装到项目…」与设置里项目的「升级…」打开同一个安装框（`workflow-install.tsx`）：主机在本机校验该版本后给出它替换的版本（vN → vM 的改动）、审阅清单、比默认宽松的步骤权限（须勾选确认）；升级时「同时改钉本项目尚未认领的工单（最多 N 张，已认领过的不改）」默认勾选，装完的提示写 AIHub 实际改钉了几张。由旧版编辑器发布过的本地工作流，列表顶部给一次性的「发布到 AIHub 并安装…」（审阅同发布，选要安装的项目；本地的那份不动）。

设置 › AIHub › 项目的详情在「成员」「仓库」之后有「工作流（N）」一节（`settings/ProjectWorkflows.tsx`）：本项目安装的公共工作流、版本、有新版本时「升级…」、作者删除的标出，「卸载」先确认（已钉住的工单照跑，新工单不能再选）；项目的可写成员（或管理员）才能改，手机上只读。

## AIHub

左侧栏「工作流」下的「AIHub」（`dashboard/`，polyforge#286 dev.30；设计 v2 的 dev.30 部分，dev.31 起「哪台机器在跑什么」来自 AIHub 的实时数据）是只读大盘：选一个 AIHub（只有一个时只显示名称；不可用的标「（不可用）」），显示这台主机为它保存的密钥能读到的全部项目，不看本机绑没绑；管理员读全部，成员读自己的项目，限定项目的密钥只读那一个，顶部写「以 X 身份（管理员／成员）」与「此密钥仅限项目 X」。数据全部来自主机的 `GET /api/dashboard*`（[主机服务说明](../workstation/service/README.md)「AIHub 大盘」），页面不发任何写请求，也没有任何修改按钮：要改的地方都是「去设置 ›」（`openSettings` 带 AIHub、项目、密钥定位落到对应页），或「去答复 ›」（打开右侧「工单」并定位到这张）、「在「工单」中打开 ›」（项目绑定了本机工作空间时）。

- 子页：运行态势、执行、执行池、项目、模型与 harness（dev.31；桌面在左侧一列；页面宽度 700px 以内时变成顶部一行横向标签，五个在 360px 宽内放得下，更多时可左右滑，当前项下划线）。
- 实时数据（dev.31）：各主机随心跳上报自己正在跑的作业（`pf fleet live`），主机最多每 10 秒读一次 AIHub 的这份数据，各子页共用：每张运行中工单的步骤与轮次、harness·模型、本步开始时间、是否在等限流退避、等待答复的问题摘要，管理员另外看到每台机器的槽位与摘下状态。本机的作业也从这里读，列表不再逐张读取步骤。某台机器的版本不上报时，它的工单写「该机器版本不上报（vX）」（能读到机器列表时带版本）；AIHub 版本不提供实时数据时，运行中的步骤与模型列写「—」并注明「此 AIHub 版本不提供实时数据」，相关的数写「—」，不另找别的读法。所选 AIHub、子页与视角存在界面状态 `dashboardAihub`、`dashboardTab`、`dashboardLens`，右侧栏开合存在 `dashboardPanel`（默认收起）。
- 视角：「运维视角」读你能读的全部；「只看我的」只留我提的、指派给我的、在我操作的机器上跑的（dev.31 起由 AIHub 按密钥对应的用户筛选，即 `pf queue --mine any`）。没选过时管理员默认运维视角，其他人默认只看我的；切换后记住。只看我的的运行态势是 6 个「我的」数，其中「我的排队」是真实计数，点它进入执行页的排队；执行页的四个状态（含排队）都只列我的。AIHub 版本过旧、不支持按我筛选时，只看我的显示「此 AIHub 版本过旧，不支持「只看我的」……」，不会把全部工单当成我的显示；运维视角照常可用。
- 运行态势：能算的数是真的（运行中、排队深度、排队已等待 p50/p95——按进入排队的时间近似、机器失联（管理员），dev.31 起加上来自实时数据的：管理员看到的已用／总槽位与失联机器另持有的张数、等待答复＝本机待答＋他机待答、限流中）；以后才有的数（吞吐、成功率、token、成本、卡住超时、失败）一律是虚线框里的「—」加「vX 起提供 · 原因」，不出示意数字。需要关注一张工单一行、原因并列，顺序由主机排好（本机待答 > 持有机器失联 > 受阻 > 限流中 > 他机待答 > 暂停），最多 8 行。点「运行中」「排队深度」「机器失联」「等待答复」「限流中」进入执行页的对应状态与「仅看」标签。
- 执行：运行中、暂停、受阻、排队（可执行）四个状态带计数（读到 200 张还有下一页写「200+」）。运行中（dev.31）一次读全部（最多 200 张），每张带实时数据，列为工单｜项目·工作流｜机器｜已运行｜步骤（本步已运行多久）｜harness·模型｜标记（本机待答、他机待答、限流中、失联）；按步骤、harness、模型、机器筛选，按项目、工作流、机器、步骤、harness、模型分组，都按全部运行中工单算（组头写这一组的总张数），页面每页显示 25 张。暂停、受阻、排队每页 25 张，游标原样交回主机，「第 1–25 条，共 N 条」（按工作流筛时没有总数），分组（项目／工作流／机器）只在本页内。项目（顶栏）与工作流在主机筛；按已运行（排队按已排队）降序。「已运行」写的是本次会话已运行多久；实时数据带来了当前步骤的开始时间且本步已运行超过 60 分钟时，这一格标黄并写「本步已超过 60 分钟」（固定阈值；正好 60 分钟不标，开始时间未知也不标）。点一行在右侧（窄页面上代替列表，「返回列表」或 Android 返回键回列表）显示只读详情：任何机器上的当前步骤与 harness·模型、别的机器上等待答复的问题（实时数据）；本机作业的步骤列表与它等待答复的问题每 30 秒读一次，别的机器的步骤列表点「读取一次进度」才读一次（经中继，有配额）。
- 执行池：还没有执行池，页首写明各项的起始期；管理员看到全部机器（操作者、角色、启动方式、版本、心跳、槽位（已用/上限 · 等待）、状态（正常／失联／升级前已摘下等，dev.31 来自实时数据；不上报的机器写「该机器版本不上报（vX）」）、正在执行，「N 张 ›」进入执行页并带「机器：X」），汇总行加上报机器的总槽位与已摘下台数；其他人只看到正在执行自己可见工单的机器。模型与 harness（dev.31）：「现在在跑」按 harness·模型列出在跑、限流中、等待答复的张数，点一个模型进入执行页的运行中并按它筛选；24 小时与 harness 版本的统计 v0.4 M1 起提供。项目：可读项目列表与所选项目的说明、我的角色、成员、仓库、最近 20 张工单、本机绑定和「现在：运行 · 排队 · 受阻」。
- 刷新：页面可见时运行态势、执行的运行中、模型与 harness 每 10 秒（主机对实时数据一次读取保留 10 秒），执行的其他状态与执行池每 30 秒、项目每 120 秒读一次；页面隐藏时不读，回到前台立即读；「刷新」立即重读。读失败时写明原因，可「重试」和「复制详情」；没有 AIHub、AIHub 不可用、内置 AIHub 未运行、密钥被拒、AIHub 版本过旧各有一句说明（除版本过旧外都带「去设置 ›」）。手机上（手机 App 与手机浏览器）「去设置 ›」同样打开设置里的对应页，返回回到大盘。
- 旧的独立 AIHub 页（左下角「aihub」链接打开的那一页）和它用的工单深链参数已删除，旧地址不重定向：主机对 `/app/` 下不带扩展名的路径一律返回主界面。

## 调试面板

桌面顶栏「主题」按钮前的「调试」图标（虫子）打开一个只读浮层，挂在顶栏下方靠右，最高 70% 窗口高，自己滚动，不推挤页面（推挤会让终端改尺寸，打开就成了写操作）；手机（Android、iPhone 应用和 700px 以内的触屏）在「设置 › 主机 › 调试」，同一组件单列显示。每类设备只有一个入口，同一页面最多一个面板（`src/renderer/debug/`，按需加载的分块；polyforge#286 dev.31）。

- 只读：面板每秒读一次本页自己的登记（`src/shared/page-debug.ts`：请求、事件流、观看，不发请求）；打开且页面可见时每 2 秒请求一次 `GET /api/workstation/debug`（[主机服务说明](../workstation/service/README.md)「调试快照」），同时最多一个、5 秒放弃。页面隐藏就暂停（显示「已暂停（页面隐藏）」），重新可见立即读一次；关闭即停，读到的值丢弃。它不调会话接口、不 lease、不开或续任何流，开关不写界面状态（手机的这一页也不记成下次打开的页）。
- 刷新调试快照用自己的最小请求，不经 `PiWeb`（无应答会让连接状态条的「短请求」链路显示断开）也不经 `fetchWithLogin`（401 会弹出登录框）：连接池占满时调试请求本身也会超时，面板不能因此改变页面。它是 `shared/connection-status.ts`「每条链路都报告」里唯一的例外；401 只在面板里说一句。
- 分三节：本页面（外壳、协议、HTTPS 与是否本机回环、可见性、连接状态、进行中的请求与统计、调试轮询的往返、本页观看）、事件流（状态、时间、帧、频道、上次结束、本页的流在主机上、本浏览器在这台主机上的全部流、主机合计、终端，HTTP/1.1 下加一张 6 格连接表）、主机（服务运行时间与维护、本次启动以来用过的会话：运行时、本轮、排队、工具、等待输入、后台、观看者、占用、日志、上次事件、上次退出，最多 50 行）。只显示状态、计数和时间：请求路径只到 `/api/<第一级>`，不显示提示词、消息、路径、配置值、主机名或地址、令牌、流 id、错误原文；会话行显示侧栏同名标题（取自页面自己的列表）。
- 顶部判定：正在读取… / 已暂停（页面隐藏）/ 问题：N（有错误为红，否则黄）/ 等待主机… / 正常。问题只在有时列出，先错误后警告：调试请求超时、变慢、登录失效、HTTP 错误、网络错误、应答不对；HTTP/1.1 下本浏览器至少占了 6 个连接中的 5 个（黄）或 6 个（红，只计已等待 1 秒以上的请求）；本页请求超过 25 秒；连接断开超过 3 秒；事件流断开待重连；事件流 20 秒无数据；主机上没有本页的流或会话的观看者（只用请求发出前就有的事实核对）；积压 ≥ 1 MiB；主机流数 ≥ 56；面板打开后主机拒绝过新流；会话运行时启动或消息等待 ≥ 30 秒；10 分钟内有运行时被系统强制结束。判定在 `debug/debug-state.ts`，每条的临界都有单测。
- 「复制 JSON」：`{kind: 'polyforge-debug/1', copiedAt, page, server, poll, issues, versions?}`，主机应答按白名单重建，会话只放 id（问题文字里也是），不含标题、流 id、地址和错误原文；版本只放页面已读到的（主机 Bundle 版本、手机应用自己的版本），不为此新增请求。
- Escape 只在焦点在面板内时关闭它，焦点回到图标，不连带关闭侧栏；输入框里的 Escape 照旧。面板渲染出错只显示「调试面板无法显示，请关闭后重新打开。」，不影响页面。
- 测试：`test/debug-state.test.ts`、`test/page-debug.test.ts`（单测），`test/debug-panel.spec.ts`（桌面）、`test/mobile-debug-panel.spec.ts`（手机三档）、`test/debug-pool.spec.ts`（真实主机上开到第 6 个标签复现 10-21 的连接占满）。
- 不开面板的 HTTP/1.1 提示：页面按 HTTP/1.1 加载（`protocolOf`，与面板「协议」一栏同一判断），且本页事件流打开时主机在首帧里给的「本登录此刻打开的流数」（`{type:'stream', id, mine}`，含本条，与调试快照的 `mine` 同一计数）≥ 5 时，连接状态条的位置显示「本浏览器已开 N 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口」，带 ✕；连接条有断线或「已重新连接」要说时先让给它。不发请求、不加定时器（`src/shared/page-stream.ts` 的 `loginStreams`，`src/renderer/ConnectionBar.tsx`）；h2 下、主机不给计数（旧主机）时都不出现。关掉后本页这次不再出现，刷新后重新判断。局限：只有作为第 5 个及以后打开（或断线重连）的页面会提示，之前打开的页面握手时数不到 5，不提示。测试：`test/connection-status.test.ts`、`test/page-debug.test.ts`（单测），`test/pool-hint.spec.ts`（真实主机，纯 HTTP 与 h2 各一路），`test/mobile-connection-bar.spec.ts`（手机三档）。

## 工单栏

连接主机后，点击「工单」查看当前主机上的活动工单（右侧栏「进行中的工单」标签；「进行中的任务」标签见上一节）。打开工单可读所属 AIHub、步骤状态和待答问题，并可修改下次派发设置（步骤启用、Harness、模型、Effort）。工单栏使用主机的 `/api/polyforge/cards`（工单列表）、`/api/polyforge/watch`、`/api/polyforge/answer` 和 `/api/polyforge/override`（读写派发设置，每次写入调用一次 `pf override`），需要主机返回明确的 Cell。顶栏「工单」按钮上的进行中数量来自 `GET /api/polyforge/running`：主机只执行一次 `pf ops status`，界面在窗口可见时每 60 秒读取一次。「完整工单」跳到工单页并选中该工单；团队消息里的工单引用（`wi_…` 或 `项目#编号`）同样跳到工单页。

工单页的「工单状态」是带复选框的多选下拉（`CheckboxSelect.tsx`）：选项是「运行中」「等待答复」「排队中」「已暂停」「已阻塞」「已完成」「失败」「已取消」，上方另有「全部」「进行中」两个快捷项；默认全部。收起时按钮写「状态」（全部，即未筛选）、「进行中」（正好是五个未结束的状态）、单个状态名或「N 项」；至少保留一个状态（最后一个勾选项和当前生效的快捷项不可点）。键盘：按钮上 Enter／空格／↓ 打开并聚焦第一个可改的复选框，↑／↓ 移动，空格勾选，Esc 关闭并回到按钮；点外面或焦点移出也关闭。所选状态在主机上读成一份分页列表（每页 50 条，按创建时间从新到旧，即 AIHub 摘要列表的顺序）：全部是 `status=all`，正好未结束的四个 AIHub 状态是 `status=active`，只选「等待答复」是 `status=awaiting`，其他组合把所需的 AIHub 状态用逗号连起来（如「运行中」+「已完成」是 `status=running,wrapped`），由主机像 `active` 一样把各状态列表合并成一个顺序翻页。「等待答复」没有对应的 AIHub 状态，按「有待答问题」筛选：`status=awaiting` 列出本机 daemon 正在运行、当前步骤在等负责人答复的工单（`pf ops status` 与 `pf watch --once` 的待答问题），不分页；和别的状态一起选时主机读 running、paused、blocked，页面按行显示的状态筛掉没选的。这类工单都标「等待答复」，只选「运行中」时不列它。主机用新版 pf 的 `pf queue --summary --limit 50 [--after <cursor>]` 读取（不带正文，详情点开时再用 `pf file show` 读）；旧版 pf 或旧版 AIHub 不支持摘要或分页时，页面显示原因（如「本机 pf 版本过旧……」「AIHub 版本过旧……」），不会退回读取全量。团队消息或右栏链到的工单不在已读到的页里（例如已结束）时，页面按编号或 `项目#编号` 单独读取并打开它。

工单行标题前标出类型（「普通」即 develop 工作流，不标）：有子工单（摘要行的 `child_count`，需 AIHub 带 polyforge#286 的子票计数）或工作流为 epic 的是「Epic」，没有工作流的是「登记」（只作记录，不执行），integrate、release、micro 分别是「集成」「发布」「微改」，其他工作流（工作空间自定义的）标工作流名。「类型」下拉按类型筛选已读到的页，和搜索一样：列表末尾仍在视野里时继续读下一页，直到列表填满或「已全部加载」。AIHub 的列表只能按一个工作流精确筛选，选不出「登记」（无工作流）和「Epic」（有子工单），所以不交给主机筛选。

「执行步骤」按主机读到的情况说明，不再一律显示「无法读取执行步骤」：还没有开始执行、登记工单不执行、由其他机器执行（本机看不到步骤）、已取消或已结束而本机没有执行记录、执行它的机器暂时没有回应（如 CORE-504）都是灰字说明；真正读取失败时显示「无法读取工单运行状态。」、主机给出的原因和「复制详情」，并可「重试」。工单页和记忆页没有「返回会话」按钮，由左侧栏的会话离开；进入工单页时焦点在页面上，按 Tab 到「工单」「任务」分段。读取失败时，「无法读取工单」「无法读取任务」「无法读取运行工单」下面多一行主机给出的原因（`reason`：哪个 AIHub·项目，pf 的错误码与说明、超时或无法解析的输出），旁边的「复制详情」复制这一行和主机的详情（`detail`：每次失败的 pf 命令、退出码和输出末尾，凭据已遮盖）。主机读取工单队列和任务列表最多等 65 秒，工单栏读取 `cards` 和 `tasks` 相应地最多等 100 秒。

工单页可以建工单：「标题」和「目标」必填，「工作流」默认「不执行，只登记」：这时按钮是「登记」（只登记，不执行），选了工作流按钮是「加入队列」。工作流的候选来自 `GET /api/workflows?workspace=`，分「内置」「本项目已安装」（所选项目在其 AIHub 上安装的公共工作流，写「· vN」，有新版本时注明；作者已删除的不列）「本地」（写「· 本地」，选中时提示仅本主机可执行；与已安装的同名时不列）三组；读不到时只能登记，可「重新读取工作流」。阻塞的工单若钉住的公共工作流版本有本机未确认的放宽项（这台主机认领它就停在阻塞、什么都不运行），详情写明版本与放宽的键，「确认并继续」只在本机记下确认（`GET/POST /api/workflow-confirmations`）并恢复该工单。`POST /api/polyforge/work-items` 只调用一次 `pf file create`（标题作 `--goal`，目标经 stdin 作正文，工作流作 `--bundle`），不调用 `pf submit`，新工单不会自动提交执行。

界面提交前会重新读取问题。主机按实际接收时的当前步骤处理原文。界面根据回执显示记录和投递情况，右栏和工单页在收到回执或问题已变化时都会重读工单，步骤进展也可点「刷新工单」核对。回执未知时，当前连接保留答复原文，同一个问题的提交按钮保持锁定。
