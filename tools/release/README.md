# 发布脚本 dev-release.sh

把 Polyforge 发布到自建分发频道 `https://dl.polyforge.silgrid.ai/channels/<频道>/`（主页 `https://polyforge.silgrid.ai`）。公开频道有三个：`release`（正式版）、`rc`（预览版）和 `dev`（开发版）。频道名就是目录名，也是签名信封里的 `channel` 字段；三个频道用同一把钥匙签名，密钥名固定 `dev`（只是个字符串，key id `dev-1a312310322d2bf5`，公钥 `dl/keys/dev.pem`）；同一条发布流程，只差目标目录。`test` 只是 kit 演练用的频道，签名用一次性钥匙（密钥名 `test`）。主页只有 `release`、`rc` 两栏，`site` 模式拒绝 `dev`；开发频道发布由 `dev-publish` 单独完成。读取规则：非开发版客户端读所选频道加上比它更稳定的频道，取最新；开发版客户端只读开发频道；某个频道没有这个系列（404）就跳过（主页由 `vm/lib/stage.mjs` 的 `siteBuilderArgv` 选信封，只含 release、rc）。顺序固定，每次都直接执行它，不再临场拼脚本。

```bash
R=<发布 worktree>/tools/release                                                                          # 见「发布 worktree」：发布的就是它的 HEAD
$R/dev-release.sh full   --version 0.3.0-rc.5 --channel rc --min-client 0.3.0-rc.5 --commit <sha> --until rehearse   # 全部构建、冒烟、演练，不发布
$R/dev-release.sh full   --version 0.3.0-rc.5 --resume publish-vm                                        # owner 批准后从发布续跑
$R/dev-release.sh host   --version 0.3.0-rc.6 --resume verify --only test-browser,test-desktop           # verify 只重跑失败的子项
$R/dev-release.sh host   --version 0.3.0-rc.6 --channel rc --min-client 0.3.0-rc.5                       # 常见：只发主机 Bundle（三个平台）与共享 AIHub
$R/dev-release.sh client --version 0.3.0-rc.6 --channel rc                                              # 少见：只发 Mac、Linux、Windows 客户端与安卓 App
$R/dev-release.sh full   --version 0.3.0 --channel release --min-client 0.3.0-rc.5 --dry-run             # 正式版：只打印每步的命令和参数
$R/dev-release.sh site   --channel rc --dry-run                                                          # 只发主页：打印主页 diff（见「只发主页」）
$R/dev-release.sh full   --rehearsal --version 0.3.0-rc.5 --min-client 0.3.0-rc.5 --commit <sha>         # 发布演练：test 频道、一次性密钥，到 rehearse 为止
$R/dev-release.sh dev-publish --from <RUN>/out                                                           # 把开发版产物中有变化的主机与共享 AIHub 发布到 dev 频道，应用用 --apps 点名才发（版本取自产物）
```

参数说明：

- `--version V`：本线（`lib/entry.sh` 的 `LINE`，0.3.0）的发布版本，准入和排序都用产品的 `packages/contract/src/release-order.mjs`（`lib/release-version.mjs`），kit、stage.mjs、pf-channel、主机和应用比法一致；开发频道版本为 `X.Y.Z-dev.YYYYMMDD.N`（同一 core 内按日期、N 排序）。版本必须新于所选频道全部上线系列（preflight 与 stage）。运行目录、Docker 前缀取 `version_tag`：`rc5`、`dev20261217-1`、`v0-3-0`（`pf286-rc5-`）。主机和客户端的版本号各走各的；同一次 full 两者相同。
- `--channel CH`：要发布的分发频道 `release`、`rc` 或 `dev`，**没有默认值**；记进 `W/release.env`，续跑不能换。`test` 只给演练和只发主页用；`site` 拒绝 `dev`。
- `--from DIR`：只用于 `dev-publish`；目录里必须有七件开发版产物与各自的 `.sha256`、`.content-digest`（三个平台的 `polyforge-host-<版本>-<平台>.tar`、`Polyforge-<版本>-arm64.dmg`、`Polyforge-<版本>-linux-amd64.tar.gz`、`Polyforge-<版本>-windows-amd64.exe`、`polyforge-android-<版本>-arm64.apk`）及安卓源码快照 `polyforge-android-<版本>-src.tar.gz`，另可选 `tools/dev-build.sh aihub` 的 5 个共享 AIHub 文件（各带 `.sha256` 与 `.content-digest`，见「本地开发版客户端」）：只要出现任一 AIHub 文件，5 个必须齐全、同一个版本且侧车重算一致；没有就当 `aihub` 系列未变化；不支持只发 AIHub 的 `--from` 目录。发布版本从这些文件名读出，所有出现的产物必须同一个开发版本且新于开发频道已有的版本。新的一轮（无 `--resume`，含 `--dry-run`）只发内容有变化的主机、共享 AIHub 和 `--apps` 点名的应用；这些都没有变化时明确拒绝，`--resume` 不做这一拒绝。
- `--apps APP,...`：只用于 `dev-publish`；要一起发的应用，`mac`、`linux-client`、`windows-client`、`android`，用逗号隔开。不写就一个应用都不发，写了也只发点到的、有变化的。记进 `W/release.env`，续跑沿用、不能再写。正式版和预览版没有这个参数，由模式决定：只发主机用 `host`，要带应用用 `full` 或 `client`；要不要带，照 [`.polyforge/release-dev.md`](../../.polyforge/release-dev.md)「要不要带应用」判断。
- `--min-client V`：host 与 full 必须给：主机接受的最旧客户端版本，写进每个原生 tar 的 `.release.json`（`minClient`）与信封；客户端低于它时提示「先更新应用」。client 与 site 不收。记进 `W/release.env`，续跑不能换。
- `--until STEP`：跑完 STEP 就停（例如 `rehearse`：什么都没发布，生成未完成的 handoff）；之后用 `--resume <下一步>` 接着跑。
- `--commit SHA`：本次要发布的提交；HEAD 不是它就拒绝（dev-release.sh、preflight、freeze 各查一次）。不给：发布 HEAD。
- `--only CHECK,...`：只和 `--resume verify` 一起用，见「verify 只重跑失败项」。
- `--rehearsal`：只用于 full，见「发布演练」。
- `RELEASE_RUN_LOCK_WAIT=<秒>`（环境变量）：发布锁被占时最多等这么久；不设就立即拒绝。演练和发布共用这把锁。
- 运行环境里的 `NODE_ENV` 一律清掉（`lib/common.sh`）：`NODE_ENV=production` 会让 `npm ci` 不装 devDependencies。

## 发布 worktree（从提交发布，RELFLOW2，plan-repo §3 第 10 条、§4）

一次发布发的是一个提交：kit 所在 checkout（`lib/common.sh` 的 `REPO` = `tools/release/../..`）的 HEAD。源码（freeze 把整个提交 `git archive` 成 `W/source`）、pf 与其中的 AIHub（pf 步骤从同一个 tar `make dev-build`）、页面（verify 的 build:web）都来自它。下文的 V 指这个提交里的 `apps/`：冻结后就是 `W/source/apps`（步骤里的 `$P`），precheck 读的是 checkout 的 `apps/`（`$APPS`）。

R 只在专用的发布 worktree 里运行：detached 在要发布的提交上、干净（没有改动和未跟踪文件；被忽略的 node_modules 不算）。preflight 三项都查，freeze 再查一次：

```bash
PR=<集成 worktree>                                                     # 例如 repos/polyforge-286-pr，分支 polyforge/polyforge-286
git -C "$PR" worktree add --detach "$(dirname "$PR")/release" <sha>    # 第一次：建发布 worktree（之后一直用它）
git -C "$(dirname "$PR")/release" checkout --detach <新 sha>           # 下次发布：移到新提交（worktree 必须干净）
"$(dirname "$PR")/release/tools/release/dev-release.sh" host --version 0.3.0-rc.N --channel rc --min-client <V> --commit <sha>
```

- 发布 worktree 要先在根目录 `npm ci`：kit 自己的 `native-envelope.mjs` 引用 `@polyforge/host`；产品依赖仍装在 `W/source` 里（deps 步骤）。
- **发版前拼接**：提交里不能有等待拼接的片段（`.polyforge/fragments.conf` 声明的目录，例如 `docs/upgrade.d/`）。发版准备时在集成分支上跑 `GOWORK=off go run ./tools/fragments assemble`（把片段逐字节接到 `docs/upgrade.md` 末尾并删掉片段），提交合入后再冻结；preflight 与 freeze 都查（`lib/common.sh` 的 `fragments_assembled`），有片段就停下并列出。冻结后的修复又带了片段，就再拼一次。说明见 docs/contributing.md「Upgrade notes: fragments」。
- 发布途中要修 R：在 lane 分支改、合进集成分支、提交，再把发布 worktree 移到新提交。新旧提交之间的改动全部在 `tools/release/**` 里时可以直接 `--resume <step>`（用新的 R，快照仍是冻结的旧提交，dev-release.sh 会打印说明）；改到别处就只能 `--resume freeze`（重建快照，之后各步全部重跑），dev-release.sh 会拒绝更晚的续跑。
- 只发主页（site）也从提交取 `apps/site`、`tools/release/lib/envelope.mjs`、`packages/contract/src`，同样要求干净、detached。

版本准入与排序：`lib/release-version.mjs`（`version_valid`、`version_in_line`、`version_cmp`）与 `vm/lib/stage.mjs` 都从同一 checkout 导入 `packages/contract/src/release-order.mjs`；preflight 用 stage.mjs 比较镜像目录的上线系列，staging 另查 index 并计算保留顺序。它不替代服务端部署 SQL 的版本范围。规则源是 `tools/release/gen-release-order.mjs`；从仓库根用 `node tools/release/gen-release-order.mjs --write` 同步 JS（shared）、`pf-channel` 内嵌的 Python 段和 Go 的 `internal/docfrag/releaseorder.go`（升级说明碎片判断「最新 tag」用它），发版自测用 `--check` 检查漂移。不要手改生成物。

## 发布类型与产物

| 类型 | 产物 | 频道路径 |
|---|---|---|
| `host`（常见） | 主机 Bundle：`linux-amd64`、`linux-arm64`、`darwin-arm64` 三个原生 tar，各带签名信封；共享 AIHub 的两个架构镜像与部署包（先于主机，AGENTS.md「Release and deploy」） | `bundle/<平台>/<版本>/polyforge-host-<版本>-<平台>.tar` 与 `bundle/<平台>/manifest.json`；`aihub/<arch>/` |
| `client`（少见） | Mac 应用（adhoc 签名，zip 与 DMG）、Linux 客户端（用户目录的 tar.gz 与 .desktop，linux-amd64）、Windows 客户端（安装程序 .exe，x64，没有微软签名）、Android APK（有 pin 时） | `mac/`、`linux-client/linux-amd64/`、`windows-client/windows-amd64/`、`android/` |
| `full` | 两者都发，版本号相同 | 同上 |

`client` 和 `full` 一定带 Windows 应用，没有参数能去掉，工具也不查它的检查结果。所以发之前先看要发的提交上 `pf windows` 有没有一次是绿的（`conclusion` 是 `success`）；没有绿的就不发 Windows 应用，这次只发 `host`。还在跑、一次都没跑过时怎么办，照 [`.polyforge/release-dev.md`](../../.polyforge/release-dev.md)「带 Windows 应用之前」的表。

```bash
gh run list --commit <提交> --json workflowName,status,conclusion --jq '[.[] | select(.workflowName == "pf windows")]'
```

每个频道、每个系列保留 5 个版本，加上线上与上一个线上版本（`prune-vm`；pf-channel 与 `stage.mjs retain` 各算一遍，必须一致）。

## 流程（full）

```
preflight → baseline → freeze → deps → verify → pf → aihub → package → bundle-check → host-smoke → mac → linux-client
→ windows-client → android-smoke → knob-audit → stage → gates → rehearse → publish-vm → prune-vm → docker-restore → secret-scan → handoff
```

host 去掉 mac、linux-client、windows-client、android-smoke；client 去掉 pf、aihub、package、bundle-check、host-smoke（`lib/common.sh` 的 `plan_for`）。凡能挡住发布的检查都在 publish-vm 之前；失败即停，频道没动。`--keep-going` 只对 host-smoke 和 android-smoke 生效。

## 每步做什么

| 步骤 | 做什么 | 产物 |
|---|---|---|
| preflight | 发布 worktree 干净、detached、HEAD = `--commit`；本地门禁的签名结果；工具、私钥权限、公钥 key id；版本新于频道全部上线系列；VM 与镜像目录一致、证书 ≥ 14 天（演练不连 VM）；deps/ 完整；host/full 要 arm64 容器能跑（共享 AIHub 的 arm64 镜像）与 buildx | — |
| baseline | Docker 基线 | `W/baseline-*.txt` |
| freeze | `git archive HEAD` → `W/source`，指纹，与上次发布的提交比较 | `W/source*`、`W/source-commit.txt` |
| deps | 快照里 `npm ci` 与 Electron | — |
| verify | 核心验证各项（`lib/verify-items.sh`，门禁记录可复用）+ `build:web` | `L/verify/`、`W/web` |
| pf | TS pf（不带 v 的版本戳，三个平台同一份字节）；每个平台 `make dev-build` 的 AIHub（`GOOS`/`GOARCH`，含 darwin/arm64）；darwin 的 `pf-pty`（`cmd/pf-pty`）；workflows 与两个 skill | `W/pf-artifact/<平台>/`、`SHA256SUMS`、`BUILD-INFO` |
| aihub | 共享 AIHub 的两个架构镜像（`W/pf-artifact/linux-<arch>/aihub`），核对镜像 ID、/aihub 的 sha256、`--version`、HTTP 应答；部署包 | `W/aihub/` |
| package | 快照的 `hostop/build.mjs` 打 hostop；每个平台 `native-package.mjs`（runtime.json 钉住的 Node、两平台都带的 Tailscale 节点——Linux 用 tailscale.json 钉住的官方发布，darwin 用同版本模块源码交叉构建（`tailscale_source_dir`），`--min-client`）；`native-envelope.mjs sign`（私钥只走 stdin，`sign_native`） | `W/bundle/<平台>/` |
| bundle-check | 信封验签（`native-envelope.mjs verify`）；解包后 `.release.json`、pf、aihub、pf-pty、runtime、tailscale、hostop、workflows、skills、web 与输入逐字节；页面 JS 无禁用文案 | `W/bundle-check/<平台>/` |
| host-smoke | 见「host-smoke」 | `L/host-smoke.log`、`W/host-smoke/` |
| mac | 快照 `package:mac`：ad-hoc 签名的应用本身（另带 `Resources/release.json`，`PF_APP_RELEASE`＝本次版本，菜单「检查更新…」比较的版本）、`verify-mac.py`（Info.plist、release.json、app.asar 与快照构建一致、文案、blockmap、签名）、test:desktop（packaged）、交付目录（zip 与 DMG 硬链接，打包器已把两者解包与签名 bundle 逐项比对） | `W/delivery/` |
| linux-client | 快照 `package:linux`（`apps/desktop/scripts/package-linux.mjs`），核对归档只有一个版本目录、可执行文件、图标与 .desktop，交付为 `Polyforge-<版本>-linux-amd64.tar.gz` | `W/delivery/` |
| windows-client | 快照 `package:windows`（`apps/desktop/scripts/package-windows.mjs`，在 Linux 上打，不用 wine；第一次要联网下载 Windows 版 Electron 和安装程序的制作工具），`client-package-check.mjs` 拆开安装程序查没有 `.node`，交付为 `Polyforge-<版本>-windows-amd64.exe` | `W/delivery/` |
| android-smoke | 有 APK 时：同源重建核对、Redroid 冷启动；主机用本次（client 运行：频道上线）linux-amd64 原生 tar 里的 station 与 web | `W/android-smoke/` |
| knob-audit | 测试开关清单（`lib/knobs.tsv`）；共享 AIHub 镜像、每个原生 tar 的 pf/web/station/hostop、Mac 的 app.asar、APK | `W/knob-audit/report.txt` |
| stage、rehearse、publish-vm、prune-vm | 见「分发频道」 | `W/channel/` |
| gates | 五道安全门：密钥扫描、信任链（信封验签、应用与安装脚本内嵌公钥、共享 AIHub 与 linux-<arch> Bundle 的 aihub 同源）、knob-audit、APK、VM 暴露面 | `W/gates/report.txt` |
| docker-restore | 清理本次前缀与 builder，核对回到基线 | `W/final-*.txt` |
| secret-scan | 日志与脚本里找私钥、token、密码（制品在上传前由 gates 的安全门 1 扫过） | — |
| handoff | `W/BUILD-INFO`、`W/handoff.md`（含真机清单提示，见 `apps/TESTING-real-devices.md`），全部 0 时更新发布状态 | `W/handoff.md` |

## 本地开发版客户端（`tools/dev-build.sh client`）

与主机的 `tools/dev-build.sh host` 同一入口的 `client` 模式（不打 tag）：`--os` 缺省取本机，darwin 出 ad-hoc 签名的 DMG，linux 出用户目录 tar.gz，windows 出安装程序（要写 `--os windows`，只在 Linux 上打）；版本为开发版 `X.Y.Z-dev.YYYYMMDD.N`（`--app-release` 可固定），写入 `Resources/release.json`（Linux 和 Windows 上只用来判断开发身份，菜单「检查更新…」只在 macOS 启用），经 `PF_APP_RELEASE` 交给 `package:mac` / `package:linux` / `package:windows`——与发布链的 mac、linux-client、windows-client 步骤同一条路径。安卓开发版用同一入口的 `android` 模式（`--version` 可固定，缺省取当天开发频道下一个版本号）：先跑 `apps/android/build-aar.sh`，再用同一个 `-Ppf.devVersion=<版本>` 跑 `:app:testDebugUnitTest` 与 `:app:assembleDebug`，把 APK、`.sha256`、`.content-digest` 与源码快照 `polyforge-android-<版本>-src.tar.gz` 写到 `~/.polyforge/dev-builds/android/`（`polyforge-android-<版本>-arm64.apk` 等是 `--from` 的安卓输入）。版本缺省时读公网开发频道的当天已有最大 N 再加 1（`lib/dev-channel-version.mjs`；频道读不到从 1 起）；一次出全部发布产物时先定一个版本，再用 `--version` / `--app-release` 传给三台主机、三个客户端和安卓。签名与 DMG 工具的位置用 `--rcodesign`、`--dmg-tools`（或环境变量 `RCODESIGN`、`PF_DMG_TOOLS`）传入；该脚本不读发布配置，在 Linux 上出 darwin 包时两者必给（下载与校验步骤见 `apps/desktop/README.md`）。构建在一次性临时树中进行：排除当前 `node_modules`，按 `snapshot_deps` 的干净流程执行 `npm ci --include=dev --ignore-scripts --no-audit --no-fund`，只额外安装 Electron，不改开发者当前工作树的依赖；交付前用 `lib/client-package-check.mjs` 检查成品，含 `.node` 或 `app.asar` 不可读即失败、不写入 `~/.polyforge/dev-builds/client/`。产物写 `~/.polyforge/dev-builds/client/`（`Polyforge-<版本>-arm64.dmg`、`Polyforge-<版本>-linux-amd64.tar.gz` 或 `Polyforge-<版本>-windows-amd64.exe`，各带 `.sha256` 与 `.content-digest`；主机三个平台的 tar 同样各带 `.content-digest`，主机旧包按版本清，留最新三个，每个版本的各架构与侧车一起留、一起删）；打包器留在 `apps/desktop/release/` 的其余产物随构建清理，便于重跑。开发版客户端有自己的应用身份：appId `dev.polyforge.client.dev`，productName 和应用名 `Polyforge Dev`（DMG 里是 `Polyforge Dev.app`，DMG / tar.gz / exe 文件名不变），Electron 的 userData 目录为 `Polyforge Dev`（与 rc/正式版的 `dev.polyforge.client`、`Polyforge`、`polyforge-client` 分开），所以能和 rc/正式版同时安装、同时打开；Linux 开发版归档的顶层目录是 `<版本>-dev`、菜单文件 `polyforge-client-dev.desktop`（`StartupWMClass=Polyforge Dev`），与 rc 的 `<版本>` / `polyforge-client.desktop` 分开；开发版写入的 `Resources/release.json` 版本是开发版本号，客户端只读开发频道并只从这里更新。Mac 本机主机不分开：`~/.local/lib/polyforge` 与 `~/.local/state/polyforge/station` 由两个客户端共用，两个客户端同时开着时，只在其中一个里安装或启动本机主机。

共享 AIHub 开发版用同一入口的 `aihub` 模式：`tools/dev-build.sh aihub [--version X.Y.Z-dev.YYYYMMDD.N]`。版本缺省按同一规则向公网开发频道取当天下一个号；按 `ARCHES`（arm64、amd64）用带版本号的构建打镜像（镜像里 `/aihub --version` 是 `v<V>`，需要 buildx 与 arm64 binfmt），跑 `aihub_image_ok` 的镜像检查，并用 `aihub_deploy_package` 按 `sql_frozen` 打部署包（不通过就不出部署包，也不开始镜像构建；`deploy/` 或 `.polyforge/deploy.sh` 有未提交改动时拒绝）。产物写 `~/.polyforge/dev-builds/aihub/`：`polyforge-aihub-deploy-<V>.tar.gz`、`polyforge-aihub-<V>-arm64.tar.zst`、`polyforge-aihub-<V>-amd64.tar.zst`、`polyforge-aihub-<V>-arm64.json`、`polyforge-aihub-<V>-amd64.json`，5 个文件各带 `<sha>  <文件名>` 的 `.sha256` 与 `<内容摘要>  <文件名>` 的 `.content-digest`（5 个 `.content-digest` 相同：`node lib/content-digest.mjs aihub FILE --source <repo>` 用 `go.mod` 钉住的 Go 工具链对不带版本号的 `cmd/aihub` 两架构构建，再对 `deploy/Dockerfile` 与部署包除 `released-versions` 外的逐文件清单计算，同一提交不同 N 摘要相同；清单里的模式只记可执行位：有属主可执行位的文件与目录记 0755，其余文件记 0644，不随检出 umask 变化；算之前不能在同一个 shell 里加载 `tools/android-env.sh`，它把 Go 换成 1.27，摘要会变）。这 5 个文件直接放进 `dev-publish --from` 目录就是可选的 AIHub 输入；构建、部署包与镜像检查循环在 `lib/aihub-build.sh`（不读发布配置，`common.sh`、`lib/steps/aihub.sh` 与 `dev-build.sh` 共用同一份）。

## host-smoke

`lib/smoke/host-smoke.sh`（步骤 `lib/steps/host-smoke.sh` 用本次 linux-amd64 的 pf 制品、runtime、W/web 和 hostop 调它）。只用于测试：

- 每个账户一台一次性普通 Ubuntu 24.04 容器（`lib/smoke/host-smoke/Dockerfile`：只有 sshd、python3、curl、ca-certificates、iproute2、procps、git、sqlite3 等运行所需包，无 systemd、无 sudo 包，也不进特权容器；sshd 只映射到 127.0.0.1 的随机端口，`CMD ["/usr/sbin/sshd","-D"]`），先 root，再一个普通账户（没有 sudo）；测试 tar 原样带上 `--tailscale` 给的三个文件（预检逐字节核对，不运行节点，也不登录）。
- 驱动 `lib/smoke/host-smoke.ts` 用客户端自己的无界面代码：`ssh-session.ts` 的登录（钉住容器的 ed25519 主机公钥、一次性密钥）+ `remote-install-native.ts` 的 `nativeUIFlow`（root 与普通账户都走首装、管理与卸载，不需要 sudo 密码）。
- 包：客户端只装开发版主机，所以不装本次的发布 tar：用同一提交的输入打三个开发版版本 a < b < c（`<core>-dev.<当天>.<1|2|3>`，pf 按各自版本重新打戳），由容器内的本地开发频道提供下载，c 把 station 换成立刻退出的脚本，作坏候选。a、b 代表 N-1、N。
- 每个账户依次：首装 a → 写一行 AIHub 标记（sqlite）→ 升级 b → 坏候选 c 自动回滚到 b → 手动回滚（每一步 `kill -9` 操作进程并断开 SSH，重连后由客户端续跑；一次都没杀到就失败）→ 两个客户端同时重跑同一个被打断的操作，只有一个所有者在做（没有哪一步完成两次）→ 保留数据卸载 → 重装 a → 杀 station 由看管进程自动拉起 → `kill -9` 看管进程后 station 继续应答、`status` 显示看管进程不在、`start-host` 接管（一套服务，无重复监听）→ 两个客户端并发 `start-host` 仍只有一个看管进程 → 容器重启后 `status` 显示看管进程与两个服务全停、`start-host` 恢复；每一步之后核对 AIHub 标记还在。
- 容器、镜像与一次性密钥在结束时删掉；Docker 名字以本次的前缀开头（`<PFX>hs-`）。失败的账户把容器里的 `<状态>/host/logs/{supervisor,station,aihub}.log` 留在 `W/host-smoke/<root|ordinary>-logs/`。

## 硬约束写在哪里

- **凭据与本机环境不在 kit 里**：私钥与公钥路径、VM 地址与发布账号及其密钥、镜像目录、发布数据目录、状态目录、scratch、两个 origin 都在仓库外的发布配置里（见「发布配置」）。
- **私钥**：只有这些读者，都只经 stdin 或管道：`sign_native`（交给 `native-envelope.mjs sign`）、`sign_channel`（交给 stage.mjs）、安全门 1 的 `scan_with_key`、secret-scan 的 `grep -F` 模式（进程替换，不落盘、不打印）。不进 argv、环境、副本或日志；xtrace 打开时拒绝。
- **不同号覆盖**：preflight 要求新版本严格新于频道（镜像目录）的全部上线系列；分发频道由 pf-channel 保证（不可变文件 link(2) 放入、ledger 不可覆盖）。
- **在用容器**：只清理本次运行前缀 `pf286-<version_tag>-` 的资源（`cleanup_prefix` 拒绝其他前缀）；buildx 只用本次自己建、自己删的 builder。docker-restore 用 StartedAt 证明基线里在跑的容器没有被重启（构建器容器（`buildx_buildkit_*`）只核对是否还在，不核对停止或重启，其余容器照常核对）。
- **冒烟失败不发布**：所有冒烟、stage、rehearse 都排在 publish-vm 之前，失败即停；handoff 会写明频道没动。
- **测试不用正式密钥**：host-smoke 的 SSH 密钥是本次生成、结束即删的；演练用一次性签名密钥；dev 私钥不签任何测试包或坏包。
- **测试不接管道**：每项输出都写进独立日志，只看退出码。重任务都在 `flock /tmp/pf286-release-heavy.lock` 下跑，整次发布还持有 `/tmp/pf286-dev-release.lock`。

## 分发频道（dl.polyforge.silgrid.ai，S1）

自建分发频道的发布步骤（分发方案 v2 §4）。它们在 host、client、full 的计划里（冒烟之后、`docker-restore` 之前），频道由 `--channel` 给出：`release`、`rc`、`dev`（`common.sh` 的 `PUBLIC_CHANNELS`；pf-channel 的 `CHANNELS` 与 stage.mjs 的 `CHANNELS` 另加 `test`），都在 VM 的 `/srv/polyforge/dl/channels/<频道>/`，同一个 Caddy `dl` 站点块服务。签名的密钥名对三个公开频道都是 `dev`（`dist_key_name`；key id `DEV_KEY_ID`，客户端钉它），公钥只有一份 `dl/keys/dev.pem`。VM kit 在 `vm/`（`vm/PROVISION.md`）。

系列：`bundle/linux-amd64`、`bundle/linux-arm64`、`bundle/darwin-arm64`（原生主机 tar 在 `<版本>/` 子目录，信封 kind `native-host`，由 package 步骤的 `native-envelope.mjs` 签、stage 原样上传；`release`、`rc`、`dev` 都有，Darwin 只给同一台 Mac 本机用）、`aihub/amd64`、`aihub/arm64`（共享 AIHub 的镜像存档与部署包）、`mac`、`linux-client/linux-amd64`、`windows-client/windows-amd64`、`android`。`latest` 固定地址只有客户端有（`mac`、`mac/latest.dmg`、`linux-client/linux-amd64`、`windows-client/windows-amd64`、`android`；`files/dl-block.caddy`，`common.sh` 的 `latest_alias`），三个公开频道都有，test 没有。pf-channel 不认识的系列一律拒收：kit 改了系列后，先用 `vm/provision.sh` 重装 VM 上的 pf-channel、pf-channel-ssh 与 pf-vm-selfcheck（preflight 与 publish-vm 的 sha256 比对会停下并提示，`common.sh` 的 `vm_helpers_current`）。publish-vm 另要求 VM 剩余 ≥ 2×上传量＋1 GiB。一个 aihub 信封（kind `aihub`、platform `linux/<arch>`）写镜像存档 `polyforge-aihub-<v>-<arch>.tar.zst` 的 `file/size/sha256`、`imageId`、`manifestDigest`、镜像里 aihub 程序的 `aihub.sha256`，和同目录部署包 `deploy: {file, size, sha256}`。

| 步骤 | 做什么 | 产物 |
|---|---|---|
| stage（`--site-only`：见「只发主页」） | 发布运行里由本次制品写 `W/channel-input/items.json`（其他调用者自己写，格式见 `vm/lib/stage.mjs` 头部；`native-host` 是 package 签好的信封，原样上传），组装 payload，**一个进程签全部新信封**（`envelope.mjs`，私钥只走 stdin），再用 `DIST_PUBKEY` 逐个验签；`--site-builder` build 主页并加进同一次上传（release、rc 两栏，每栏按读取规则取本频道与更稳定频道里最新的 mac、Linux 与 Windows 客户端、android 信封，本次上传的优先于镜像目录线上的，主区是 rc；每个有 mac 信封的频道一份 `install-mac-<频道>.sh`，`install-mac.sh` = rc 的；test 频道的主页只有 test，`V/site/README.md`），镜像目录里 pf-channel 发布过、这次主页不再生成的 site 文件列进 PROMOTE.json 的 `remove` 与 plan.json 的 `site.remove`（promote 最后删除；stage 日志与 rehearse 的 dry-run 都列出）。镜像目录里已有的同名不同字节、或系列线上版本不早于本版本时拒绝。`dev-publish` 的 stage 只对这次发的系列签信封、上传与写指针，仅 Mac 选中时渲染 `site/install-mac-dev.sh`，不构建主页 | `W/channel/{run, upload/PROMOTE.json, upload/files/…, payloads/, plan.json}` |
| rehearse | 镜像目录的副本上（`common.sh` 的 `can_hardlink`：从镜像目录往运行目录试链一个文件，成了才硬链接，否则完整复制——同一 st_dev 的两个挂载点之间 link() 也是 EXDEV），用 VM 上同一个 `pf-channel` 完整 promote；指针等于 stage、全部信封验签且引用可解析、修剪 dry-run 与独立算出的保留集合不相交、`revert --snapshot` 能回到 promote 前。选本地目录而不是容器：决定发布什么的都在这里逐字节跑；sshd、rrsync、Caddy、TLS 由 vm-check 和 publish-vm 的公网后检查覆盖 | `W/channel/rehearse/*.json` |
| publish-vm | VM `status --json --verify` → `vm-now.json`；断言 VM 的两个 helper 与 kit 同 sha256、无锁、ledger `+a`、磁盘 < 85% 且剩余 ≥ 2×上传量＋1 GiB（status 的 `disk_free_bytes`，`common.sh` 的 `vm_room`；dev.31 起）、VM 与镜像目录一致（续跑时也可以是 VM 已换上本次的版本、镜像目录还是发布前的）→ 还没有 `vm-before.json` 才从 `vm-now.json` 留一份，续跑不改写它 → rsync 到 `incoming/<run>/` → promote（dry-run 覆盖的路径和字节须与 rehearse 相同）→ 公网 HTTPS 后检查（新指针与 stage 逐字节相同并验签、新文件 sha256）→ 镜像目录同样 promote、再核对一致（续跑时哪一边已是本次的状态，就跳过那一边的上传和 promote） → 写 `W/channel/published`（run 与 plan.json 的 sha256，续跑见到它就直接结束）。promote 被拒 exit 1（VM 未动）；之后任何失败都 `revert --snapshot vm-before.json`，exit 10 | `W/channel/vm-*.json`、`post-check.txt`、`mirror/snapshots/<run>.json` |
| prune-vm | VM 的 dry-run 删除清单不超出镜像目录的（上次断在两者之间时更少），镜像目录的清单与 `stage.mjs retain` 的保留集合不相交、VM 与它算出的保留版本相同 → `prune --confirm <清单 sha256>`（VM，再镜像目录，各用自己的清单；VM 已没有要删的就跳过）→ 已删路径 HTTPS 404、上线指针 200 | `W/channel/*prune*.json`、`retain.json` |

**硬约束**：

- **VM 永远见不到私钥**：签名只在开发机，`sign_channel`（lib/common.sh）把 `DIST_KEY` 作为 stdin 交给 stage.mjs，不进 argv、环境、副本或日志；xtrace 打开时拒绝。VM 上只有 Caddy 自己的 TLS/ACME 密钥；VM 不验签，验签在开发机（stage 之后、rehearse、公网后检查、vm-check）。`test` 频道不得用正式密钥（`dist_check`：公钥不得等于 `keys/public.pem`，stage 又用给出的公钥验每个信封）。
- **ledger 不可变**：`/srv/polyforge/ledger.tsv` 是 `chattr +a`，pf-channel 只以 O_APPEND 打开；修剪和清理也只追加行。任何文件名只要 ledger 记过（哪怕已修剪），就不能以别的字节再发。
- **不覆盖**：不可变文件用 `link(2)` 放入，已存在即拒绝整次 promote；上线指针只能指向严格更新的版本（revert 除外）。
- **破坏性操作都要 `--confirm`**：`promote --confirm <版本>`、`prune --confirm <删除清单 sha256>`、`revert --confirm <快照 sha256 | 版本>`、`purge-test --confirm test`。
- **只发布 `DIST_CHANNEL`**：没有默认值；不设就拒绝。
- **镜像目录是真源**：`$PF_RELEASE_MIRROR/`（tasks 目录，不受 sessions 14 天保留期影响）：`root/` 与 VM 的 `/srv/polyforge` 同布局、由同一个 pf-channel 写；`snapshots/<run>.json` 是每次发布前的 VM 快照（以后 `revert --snapshot` 的目标）。每次发布前后都核对 VM 与它一致。

变量（lib/common.sh，值来自发布配置）：`VM_IP`、`DL_ORIGIN`、`SITE_ORIGIN`、`PUB_USER`（发布账号，强制命令）、`PUB_SSH_KEY`、`MIRROR`、`DIST_CHANNEL`/`DIST_KEY`/`DIST_PUBKEY`/`DIST_KEY_NAME`、`DIST_MAX_DISK_PCT`。

手工操作（都经发布账号的强制命令）：

```bash
. $R/lib/common.sh
pub_ssh status --json --verify                     # VM 现状
pub_ssh ledger                                     # ledger 原文
snap=$MIRROR/snapshots/<run>.json                  # 回到某次发布之前（VM 与镜像目录都要做）
pub_ssh revert rc --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
pfc_at "$MIRROR_ROOT" revert rc --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
pub_ssh revert rc mac --to-version 0.3.0-rc.4 --confirm 0.3.0-rc.4   # 只停发一个系列（镜像目录同样做）
```

本地测试：`test/channel/`（pf-channel 单元测试、强制命令允许/拒绝清单、四个步骤对 fake VM 的流水线），由 `test/run-tests.sh` 调用。

## 发布配置（仓库外，RELFLOW）

kit 的代码里没有凭据和本机环境的具体值；它们在一个文件里，由 `lib/config.sh` 读：

- 位置：`$PF_RELEASE_CONFIG`，默认 `${XDG_CONFIG_HOME:-~/.config}/polyforge-release/release.env`。理由：按用户、在家目录，不在 workspace 和任何 checkout 里（kit 进 monorepo 后也不会被提交），是 XDG 给工具配置的位置；要多套配置时用 `PF_RELEASE_CONFIG` 指过去。
- 模板：`config/release.env.example`（只有 `<…>` 占位符，照抄会报占位符错误）。`install -D -m 600 config/release.env.example ~/.config/polyforge-release/release.env`，再逐行填。
- 格式：`KEY=value`，`#` 注释；值按字面（不展开 `$`、反引号；去一层引号；开头的 `~/` 换成 `$HOME/`）。未知键、重复键、缺必需键、占位符、路径不是绝对路径、origin 带路径、文件组或他人可写，都一次列出全部问题并停下。
- 必需：`PF_RELEASE_SIGNING_KEY`、`PF_RELEASE_PUBLIC_KEY`、`PF_RELEASE_DATA_DIR`（artifacts/、deps/、gate-records/）、`PF_RELEASE_MIRROR`、`PF_RELEASE_STATE_DIR`、`PF_RELEASE_SCRATCH`（sessions/、raw/）、`PF_RELEASE_DL_ORIGIN`、`PF_RELEASE_SITE_ORIGIN`、`PF_RELEASE_VM_HOST`、`PF_RELEASE_VM_PUB_USER`、`PF_RELEASE_VM_PUB_KEY`。可选：`PF_RELEASE_VM_ROOT_KEY`、`PF_RELEASE_VM_HOSTKEY`、`PF_RELEASE_VM_SSH_ALLOW_FROM`（只有 `vm/provision.sh` 用）。已删的键（`PF_RELEASE_VM_DEVLIST_KEY`、`PF_RELEASE_AIHUB_ORIGIN`、`PF_RELEASE_AIHUB_ADMIN_KEY`、`PF_RELEASE_LEGACY_ORIGIN`、`PF_RELEASE_ANDROID_ENV`）：本机 `release.env` 里还有它们时会报未知的键，删掉那几行；安卓环境一律用 `tools/android-env.sh`。
- 原有的环境变量覆盖照旧优先：`RELEASE_STATE_DIR`、`RELEASE_SESSIONS`、`RELEASE_RAW`、`RELEASE_ARTIFACTS`、`RELEASE_RUN_LOCK`、`RELEASE_HEAVY_LOCK`、`RELEASE_GATE_RECORDS`、`MIRROR`、`PUB_SSH_KEY`、`DIST_*`。
- 单元测试自己写一份配置（`$T/release.env`）：只从本机配置取只读的公钥、发布数据目录和两个 origin，私钥、VM、发布账号、镜像目录、状态目录都是假的；门禁记录与重任务锁也用临时目录。另外只把 VM 地址、发布账号、发布私钥的文件名、允许连接的地址读出来当 grep 的模式（plan-repo §9 P2 的防泄漏检查，kit 里包括文档都不得出现），不连接、不打印。

## 冻结前检查（precheck.sh）

`precheck.sh [--product-root V] [--client-out DIR] [--work DIR]`（V 默认本 checkout 的 `apps/`）：在冻结之前对 V 跑 kit 自己的检查，所有项都跑完再一起报，只读 V，只写 `--work`（默认 `SCRATCH/sessions/<UTC>-286-precheck-<hex>`），报告 `report.txt`：

1. verify-mac 静态：`lib/smoke/verify-mac.py --static`（发布时 mac 步骤用的同一个 `client_build_checks`）对 V 的客户端构建；构建比 `desktop/src` 旧就判为过期（先 `npm run build`）。
2. 页面禁用字样：`client` 的 `npm run build:web` 到 `--work/web`（依赖是 checkout 根的 `npm ci`），再用 bundle-check 的同一个扫描（`page_text_scan`：「工作站」「客户端」「randomUUID」不得出现在页面 JS 里）。

本地门禁的 G8（`tools/gate/lib/g8.sh`）在 HEAD 的归档快照上跑它（`--product-root` 指向快照，客户端在快照里构建）；开关清单、冒烟与门禁脚本的语法和扫描器自测由门禁的 Q 跑（`tools/gate/gate.sh --groups Q`）。

只有发版才跑的检查（门禁里没有，要本次的制品、签名私钥或真实 VM）：gates 的真扫描（白名单 `lib/gates/secret-allow.tsv`）、`lib/gates/envelopes.mjs`、`lib/gates/trust-chain.py`、`vm/vm-check.sh`、`apps/android/e2e/check_apk_hooks.py`，以及 `lib/smoke/android-smoke.py`、`lib/smoke/host-smoke.sh`。给发版步骤新加的测试若只有发版能跑，补在这里。

## 本地门禁的记录与签名结果

完整验证只在本地门禁（`tools/gate/gate.sh`，说明在 `tools/gate/README.md`）跑；GitHub CI 不跑测试，唯一的例外是 `.github/workflows/pf-windows.yml`：只跑只有 Windows 才能跑的检查，发 `windows-client` 之前要是绿的（见 `docs/contributing.md`）。门禁的 G8 把 HEAD `git archive` 成快照，照 deps 步骤装依赖（`snapshot_deps`：根 `npm ci`、electron 链接与二进制），跑 verify 的 11 项——命令只定义在 `lib/verify-items.sh` 一处，verify 步骤和门禁用的是同一份。门禁每次完整运行都写一份记录 `GATE_RECORDS/<提交>.txt`（默认发布数据目录下的 `gate-records/`，`RELEASE_GATE_RECORDS` 可改），并用发版签名私钥签一份结果 `<提交>.result`；preflight 要求冻结的提交有有效的签名结果。

**批次的顺序**：拼接升级说明片段的提交 F（`go run ./tools/fragments assemble`）→ 在 F 的干净 worktree 里跑本地门禁（dev 版 `tools/gate/gate.sh --release`，可以有偶发项；rc 和正式版 `tools/gate/gate.sh --release --strict --no-reuse`，整套重跑、不收偶发）→ 推送 F → `tools/gate/post.sh F`（结果贴到提交上，CI 的 `gate-verify` 据此变绿）→ `dev-release.sh`。发版只认本地的签名结果，不等 CI。

记录里与发布有关的：

- 指纹：`commit`，然后是工具链指纹 `lock`（根 `package-lock.json` 的 sha256）、`node`、`npm`、`go`（`go version`）、`playwright`（装上的 playwright-core 版本与 `PLAYWRIGHT_BROWSERS_PATH` 下的浏览器目录），再接环境行 `env.umask`、`env.user`、`env.home`、`env.engine`、`env.tool.<名>`（`tools/release/lib/env-fingerprint.sh` 按仓库 `.polyforge/verify-scope.conf` 的 `env_tool=` 输出）。**工具链指纹只在 `lib/toolchain-fingerprint.sh` 定义一次**（不读发布配置，任何 checkout 都能跑），门禁的组指纹也用它；
- 环境设定：kit 的 umask 取自同一份声明的 `env_umask=`（`lib/env-settings.sh`，dev-release.sh、precheck.sh、run-check.sh 开头引入；没声明或写错就停下），门禁也引入它，于是门禁记录和发布 verify 在同一 umask 下产生；PATH、HOME、用户不同的话环境行不同，记录就不复用；
- `recorded`、`work`、`release`、每组一行 `group`，以及每项一行 `item <组.项> <退出码> <日志路径> <来源>`（来源 `run`、`flaky`（红过，单独复跑全过），或复用的那份记录；门禁的 `G8.test-browser` 来源是记录时，也可能只跑了一部分 spec、其余取自那份记录，那份记录里它可能是红的，这一轮的退出码也可能不是 0，跑了哪些文件看日志开头 `> playwright test` 那一行）；verify 的 11 项是 `G8.<名字>`（`common.sh` 的 `GATE_VERIFY_GROUP`）。

### 按项复用（verify 与门禁的 G8 都这样）

一项可以复用另一提交 A 的记录（`GATE_RECORDS/*.txt`，按 `recorded` 新的在前找），三个条件都要满足：

1. A 的工具链指纹与环境行与本次相同（本次 = 冻结快照装好依赖后的，门禁是归档装好后的；加环境行以前写的记录没有 env 行，一律不复用）；
2. 该项在 A 的退出码是 0（失败过的项一律重跑），来源也不是 `flaky`（偶发的项同样重跑）；
3. `git diff --no-renames --name-only A 本次` 里的每个文件都不是该项的输入（挪动的文件两个路径都算）。

门禁的浏览器测试多一种情况：test-browser 要重跑、而输入里只有 `*.spec.ts` 变了时，只跑变了的和上次红过的文件（`tools/gate/README.md`「复用」）。发布的 verify 没有这一种，要么整项复用，要么整项跑。

**输入**写在 `lib/verify-items.sh` 里紧挨每项命令的 `inputs` 上（glob，`*` 跨目录）：产品路径＋它自己的测试文件＋它调用的 kit 文件；`--not` 后面是只属于别的项的测试文件（那一项的命令跑它，本项不读它）。每项都另带 `verify-items.sh`、`common.sh`（命令与 runner）、根 `package.json` 与锁文件。根脚本也跑其中几项，所以 `tools/test-station.sh` 算 station 三项的输入，`tools/netns-run.sh` 算经它跑的 test-browser、test-e2e-workstation、bundle、segfetch、site 的输入（GATESPEED）。依据（grep 核对，dev.31 RELTOOLS；rc.1 GATESPEED 补了测试读到的仓库其他位置，并由守护用例钉住，见下）：

- 客户端 5 项读 `apps/desktop/`、`@polyforge/*`（`packages/`、`apps/pf/`）、`apps/hostop/state/`、它测试里 import 的 `apps/station/` 模块、`tsconfig.base.json`；test-unit 另读 `tools/unit-env.mjs`（单元测试的环境）、`apps/brand/`、安卓的 `ic_launcher.xml`、主页的 `favicon.svg`（brand-icon）、`hostop/`；test-browser 另读 `apps/brand/`、安卓外壳的 `ShellPolicy.kt`（android-shim 照它模拟外壳）；fixture 与 e2e 还读仓库的 `workflows/`、`skills/`（typecheck 不读这两个）；e2e 另读 `apps/station/`（从源码起主机服务）；desktop 另读 `lib/run-desktop-smoke.sh`。测试文件各归一项：`*.test.ts` → test-unit（也是 typecheck 的输入，tsconfig 含 test/），`*.spec.ts` 与 `playwright.config.ts` → test-browser（两者也是 test-unit 的输入：phone-widths、playwright-commonjs 读页面测试文件，playwright-slots 读 `playwright.config.ts` 的 `SLOT_PORTS`），`workstation-e2e.mjs`、`desktop-smoke.mjs` 各归 e2e、desktop（`.mjs` 不在 tsc 里）；
- service 两项读 `apps/station/`、`packages/`、`apps/pf/`、`apps/desktop/src/`（测试 import 共享契约等）和 `test/fixtures/teardown.ts`；service-test 另读 `tools/unit-env.mjs`、`workflows/`（station-engine 测试）、`skills/`、仓库的 `test/fixtures/transcripts/`（adapter 测试回放的录制）、`test/fixtures/butler/`（票管家手册测试的假 Pi）和 `docs/reference/workflow-contract.md`（步骤环境变量测试比对的表）；
- bundle 读 `apps/station/bundle/`、整个 `apps/station/`（bundle 打包 service）、`packages/`、`apps/pf/`、`tools/third-party.mjs`（打包时内联的三方依赖别名与许可横幅）、`workflows/`、`skills/`、`deploy/` 的 Dockerfile 与 compose、`test/fixtures/teardown.ts`（它的测试 import）；segfetch 读 `apps/site/segfetch.sh` 与它的测试、测试服务器；site 读 `apps/site/`、`lib/envelope.mjs` 与 `packages/contract/src/`（build.mjs 内联 segfetch.sh、用 envelope.mjs 验签、按共用的发布版本规则准入版本），它的测试还读 `conformance/tables/release-versions.json`、 `apps/brand/icon-master.svg`（页面强调色）、首页链到的 `docs/` 标题，以及 `tools/release/vm/files/Caddyfile.tmpl`（`smoke.mjs` 核对的 CSP）和 `apps/desktop/package.json`（`smoke.mjs` 用客户端的 Playwright）。
- 仓库 `test/ts/` 中，`github-fixture.mts` 由 `github-auth.spec.ts` 导入，只影响 typecheck 和 test-browser；`hub.mts` 由 `hub-writer.test.ts` 导入、`path.mts` 由站点的 Harness 测试导入，都只影响 service-typecheck 和 service-test。夹具既是测试输入，也是相应 tsconfig 的导入依赖。
- **守护用例**（`test/inputs-reach.mjs`，由 `test/repo-checks.sh` 跑，在门禁的 Q 里）：每个跑测试的项，它的测试文件（以及顺着引到的 `apps/` 下模块）用相对路径点名的（`'../x'`、`'./x'`），或从自己所在目录用字面量拼出来的（`join(here, '..', 'x')`、`resolve(import.meta.dirname, 'x')`、`new URL('x', import.meta.url)`）、仓库里存在的文件，都必须是该项的输入，否则逐条报出；test-browser 的 spec 被别的文件读到也报出，因为门禁可以只跑改过的 spec。看不到的：参数不全是字面量的拼接（`join(dir, name)`）、以别的目录为基准的拼接（`join(dir, 'x')`）、文件自己所在的上级目录（作拼接的基准）、`node_modules/`；两个 typecheck 项不在内（tsc 只读 import，已由 src 的 glob 覆盖）。

**没有任何一项读的路径**（`VERIFY_NOT_INPUTS`，写死；上面点名的文件除外，输入优先）：`docs/`（site-test，以及 service-test 读的 `docs/reference/workflow-contract.md` 除外；客户端测试里的 docs/ 只是夹具路径字符串）；`test/`（上述测试夹具除外）、`internal/`、`cmd/`、`go.mod`、`go.sum`、`Makefile`（Go 的 AIHub）；`conformance/`（运行时没有读；pf-core 的生成代码在 packages/ 里）；`deploy/`；`.github/`、`.polyforge/`；`tools/`（kit 里各项调用的文件已在上面作为输入，先于这条判定）；`apps/android/`、`apps/brand/`（上面点名给客户端与 site 的几个文件除外）；根上的说明文件与 `.gitignore`、`.nvmrc`（Node 版本在工具链指纹里）。**既不是任何项的输入、也不在这张表里的改动判断不了**：那份记录对所有项都不用（全量跑），原因写进计划。判法本身出错时也一样全跑，不复用：某项的输入表读不出（`verify_inputs` 失败或什么都没打印），或判法没给出结果（`verify_plan` 只认以空格或 `?` 开头的答案）。

计划写在 `L/verify/plan.tsv`（每项 `reuse <记录> <提交>` 或 `run <原因>`），每项一行「复用自 <提交>」或「要跑：<原因>」；`L/verify/reused-from.txt` 每个复用项一行（名字、提交、记录），handoff 写明哪几项复用自哪个提交。`VERIFY_REUSE=0` 不复用（门禁的 `--no-reuse` 是它自己的，发布工具不读）。`--resume verify --only` 沿用本次运行的上次结果前，先核对工具链与环境和那次（`L/verify/fingerprint.txt`）相同，不同就拒绝、要全量跑。

**发版才跑的检查按路径登记**：仓库 `.polyforge/verify-scope.conf` 的 `release_check=` 把 test-desktop 和发布工具自测登记到它们的路径上，develop 车道的轻量验证碰到这些路径时在主机上跑 `lib/run-check.sh <项>`（与 verify 同一条命令、同一个 runner；要本机的发布配置，checkout 没装依赖时照 deps 装一次；`test-desktop` 在 HEAD 导出的临时副本里装依赖并运行（只含已提交内容，未提交的改动不在内），不读写检出的 `node_modules`）。`check_capability=` 声明检查需要的本机能力，缺能力的检查进入计划的 `deferred`、留给发布门禁，不当作失败也不写成通过。门禁 Q 里的 `test/repo-checks.sh` 核对每条的名字是 verify 的一项（或发布工具自测）、路径都是该项的输入。build:web 每次都跑（它产出 Bundle 里的页面）；verify-installer、pf、package、bundle-check、六道门、各冒烟、drill、android-smoke、rehearse 都照跑。dry-run 的 verify 打印 `--commit`（或 HEAD）的计划，工具链取本 checkout 的安装。

演练（dev.31，dry）：dev.30 的 `2bc997a4` 记录（14 项、test-local=1）对提交 `be3de369`：两者之间改的 13 个文件里只有 `apps/desktop/test/local-workstation-smoke.mjs` 是某项（test-local）的输入，其余是 `.polyforge/`、`docs/`、`test/*.go`、`lib/smoke/verify-mac.py`（不在 14 项里）→ 13 项复用、只跑 test-local；改一个 `apps/desktop/src` 文件 → 6 个客户端项与 import 它的 service 两项重跑；改锁文件 → 工具链不同，全部项都跑。

### 分路并行

`verify_items_run` 按 `lib/verify-items.sh` 的 `VERIFY_LANES` 把要跑的项分成几路同时跑：test-browser、segfetch-test 各自一路，bundle-test、site-test 一路，其余各项（typecheck、test-unit、e2e、desktop、service typecheck/test）最后一路；每路里的项依次跑，**一次**拿重任务锁（`HEAVY_LOCK`），各项不再各自 flock。各路不共享东西：浏览器那路在自己的网络命名空间里（fixture 端口 4490、各 spec 自己的服务器），写 `L/verify/test-results` 与客户端的 `.cache/browser-fixture-4490*`；station 各项起服务时要么在自己的命名空间里（segfetch 的 TLS 那例、netns 里的 bundle、segfetch、site），要么只用系统挑的临时端口（listen 0：segfetch），临时目录各自 mkdtemp（`tools/test-station.sh` 用同样的命令同时跑它们）；test-desktop 在 `W/desktop` 里构建客户端副本；e2e 的 build:web 写它自己的目录；Xvfb（desktop）自选空闲显示。segfetch-test 的 segfetch.sh 用例在 dash 与 bash 下同时跑（`site/test/segfetch.test.sh`，各有自己的服务器与文件）。不许写死端口或临时目录以外的固定路径，否则并发下会撞车。1 分钟负载超过 `VERIFY_PARALLEL_MAX_LOAD`（默认 CPU 数的 3/4）时先等它降下来，每 5 秒看一次，最多 2 分钟（门禁前一组留下的负载在这段时间里会降下去），仍超过才串行；`VERIFY_PARALLEL=0` 或只有一路有项时也串行。浏览器那路的 Playwright worker 数：`VERIFY_BROWSER_WORKERS`（默认 8，经 `CLIENT_BROWSER_WORKERS` 交给客户端的 playwright.config.ts：每个 worker 一路 fixture 服务器，端口 4490＋20·i，都在浏览器那路自己的网络命名空间里，别的路碰不到）。

门禁传入 `CLIENT_BROWSER_LATE_AFTER` 时，浏览器默认开 16 路。分路并行且含浏览器时，验证脚本在等待名单里加上 `$VERIFY_OUT/others-done`，其余各路结束后写这个文件。串行或只跑浏览器时只等门禁指定的文件。发版自检让 `dev-channel-test.sh` 和其余用例同时跑，最后一起计数。

## verify 只重跑失败项

verify 有子项失败时，步骤最后一行给出命令：`dev-release.sh <模式> --version <v> --resume verify --only a,b`。`--only` 的名字是 `VERIFY_ITEMS` 各项与 `build-web`；只重跑这些，其余沿用本次运行同一快照（`L/verify/snapshot.txt` = 冻结的提交与指纹）的上次结果，全部为 0 才算 verify 通过，之后照常往下跑。快照变了（从 freeze 续跑过）或某项在本次运行里还没有结果，就拒绝，要去掉 `--only` 全量跑。`exit-codes.tsv` 只追加，同一项以最后一行为准。

## 开发频道发布（dev-publish）

```bash
$R/dev-release.sh dev-publish --from <RUN>/out [--apps mac,linux-client,windows-client,android] [--dry-run] [--until STEP]
```

发一次开发版从头到尾怎么做（打包、试发、演练、问人、发布、核对）见 [`.polyforge/release-dev.md`](../../.polyforge/release-dev.md)；下面讲 `dev-publish` 自己做什么。

- 计划只有 `stage rehearse publish-vm prune-vm`：不构建、不签包、不跑 preflight/gates/handoff；频道固定 `dev`，不接受 `--channel`、`--version`、`--min-client`；版本从 `--from` 目录的七件（及出现的 AIHub）产物读出（`X.Y.Z-dev.YYYYMMDD.N`），只校验它是开发版本、所有出现的产物一致且新于镜像目录 `dl/channels/dev` 已有的开发版本，不在发布时分配新号。
- 输入七件仍必需（各带 `<sha>  <文件名>` 的 `.sha256` 与 `<64 位小写 hex>  <文件名>` 的 `.content-digest`）：三个平台的 `polyforge-host-<版本>-<平台>.tar`、`Polyforge-<版本>-arm64.dmg`、`Polyforge-<版本>-linux-amd64.tar.gz`、`Polyforge-<版本>-windows-amd64.exe`、`polyforge-android-<版本>-arm64.apk`，另带安卓源码快照 `polyforge-android-<版本>-src.tar.gz`（不发布，用来校验 APK 摘要与重建同源）。可选的共享 AIHub 输入是 `dev-build.sh aihub` 的 5 个文件及其 `.sha256`、`.content-digest`：`polyforge-aihub-deploy-<版本>.tar.gz`、`polyforge-aihub-<版本>-arm64.tar.zst`、`polyforge-aihub-<版本>-amd64.tar.zst`、`polyforge-aihub-<版本>-arm64.json`、`polyforge-aihub-<版本>-amd64.json`；出现任一文件时 `dev_input_check` 要求 5 个齐全，逐个核对 `.sha256`，并只从一个产物用 `lib/content-digest.mjs aihub` 重算内容摘要与 5 个 `.content-digest` 侧车比对（缺失、格式不对或过期都拒绝）；没有任何 AIHub 文件时当作 `aihub` 未变化。七件与安卓快照的校验不变：`dev_input_check` 在签名前用 `lib/content-digest.mjs` 从文件重算摘要并与侧车比对（APK 取源码快照逐文件清单与签名证书），侧车缺失、格式不对或过期都拒绝。版本在出产物时定下：`tools/dev-build.sh` 缺省读公网开发频道 `https://dl.polyforge.silgrid.ai/channels/dev/` 的 `index.json` 与各系列 manifest（含 `aihub/<arch>/manifest.json`）当天已有最大 N 再加 1（读不到从 1 起）；同一批产物先算一次版本，再用 `--version`（主机与 AIHub）、`--app-release`（客户端）与 `--version`（安卓）固定为同一个号。主机信封由 `sign_native` 签（`minClient` 取自 tar 的 `.release.json`，并带 `--content-digest`），Mac/Linux/Windows/APK/AIHub 信封由 `stage.mjs` 签；Mac 只发 DMG（payload 的 `file` 就是 DMG），Linux 条目的 `platform` 是 `linux/amd64`，Windows 是 `windows/amd64`；AIHub 由 `aihub_items` 生成两个架构的条目（存档、部署包、imageId、manifestDigest、aihub.sha256 与 `contentDigest`），只对选中的系列进 stage。非 dry-run 在签名和上传前用 `lib/client-package-check.mjs` 检查选中系列的 Mac/Linux/Windows 包（外层含 `app.asar.unpacked` 及 `app.asar` 内实际条目不得有 `.node`，`app.asar` 须存在可读），失败即停、频道不动。
- 选中的安卓系列：`stage.sh` 调 `lib/android-pin.sh` 存档 APK 与源码快照（同一 APK 与源码快照可重入，`--resume stage` 不覆盖），校验包名必须是 `dev.polyforge.android.dev`、`versionName` 等于发布版本，再从快照离线重建 arm64 APK 用 `same-source-arm64` 核对，并跑 `check_apk_hooks.py --owner` APK 安全门；本机无 binder/KVM，`dev-publish` 固定不跑 Redroid 冒烟并在步骤日志写一行原因。
- 按系列比较内容：`native-host`（三平台任一不同则三平台整组）、`mac-app`、`linux-client`、`windows-client`、`android`、`aihub`（两个架构任一不同则两架构整组）各自与本系列线上 manifest payload 的 `contentDigest` 比较；线上缺该字段（旧 manifest）或没有该系列 manifest 视为有变化；AIHub 输入不存在时 `aihub` 不参加选择（当作未变化）。选中的是有变化的主机和 `aihub`，加上 `--apps` 点名且有变化的应用；新的一轮（含 `--dry-run`）开头打印两行：「这次发：…」和「有变化、这次不发：…」，后一行附上要带上这些应用时用的 `--apps`。只对选中的系列签信封、上传文件、写 manifest 与指针；未选中系列的指针、`latest` 与旧文件不动，`index.json` 始终推进到本版本并按系列记录各自 live 版本。**没有选中的系列时（全部没有变化，或只有没点名的应用变了），新的一轮（含 `--dry-run`）在创建运行目录前以 rc=1 拒绝，写「内容没有变化」并列出攒着的应用**；`--resume` 跳过该拒绝。
- 各系列的 dev 版本各自前进，不要求连续；同一批产物仍共用一个版本号（`dev_input_version`）。各系列签名信封 payload 带可选 `contentDigest`（64 位小写 hex）：`dev-publish` 给 host 信封传 `--content-digest`、给 Mac/Linux/Windows/Android/AIHub item 带 `contentDigest`（AIHub 的值加到 `aihub_items` 的两个条目上），`stage.mjs build` 校验其格式并写入信封（`native-host` item 的值必须与预签信封一致，`aihub/<arch>` 两架构同值）；`host|client|full --channel dev` 仍可不带该字段。`index.json` 不加该字段，`packages/contract/src/envelope.ts` 与 `pf-channel` 允许额外 payload 字段，无需改 VM。
- 额外生成并上传唯一的 site 文件 `site/install-mac-dev.sh`（模板 `apps/site/install-mac-dev.sh`，钉住本次 dev mac 信封字段与 dev 公钥），**只在 `mac` 系列选中时**渲染与上传；否则不动线上脚本。不重建也不上传主页；开发频道的 `latest` 路由由 `dl-block.caddy` 提供。
- 公网后检查（`publish-vm.sh` 的 `post_check`）覆盖 stage 的每个新指针（含 `aihub/arm64/manifest.json` 与 `aihub/amd64/manifest.json`）：取回比对 stage 字节并用 `DIST_PUBKEY` 验签；每个新文件（含两架构的镜像存档与部署包）取回核对 sha256；失败即 `revert --snapshot`，exit 10。
- 发布包含 `aihub` 系列时（dev、rc、release 频道都一样；`test` 频道不打），`publish-vm` 在 VM 与镜像目录 promote 成功、一致且 incoming 清理之后，在 kit 所在 clone（`REPO`，同一 clone 的 worktree 共享 tags）本地创建 annotated tag `v<版本>`（如 `v0.3.0-dev.20261221.2`）（`host`/`full` 指向冻结的提交）；发布前先核对同名 tag：已存在且指向本次提交算成功（重试可重入），指向别的提交则拒绝，不含 `aihub` 的发布不打 tag，发布失败/回退不打 tag。tag 只在本地创建、不推送：照 `.polyforge/release-dev.md` 推。`released_versions` 与 `sql_frozen`/`shipped_revs` 都读这些 tag，不另建记录。
- 运行目录与日志命名 `<UTC>-286-dev-<日期>-<N>-<hex>`；不写 `last-release.env`、`releases.tsv`，失败也不生成 handoff。

## 只发主页（site）

只改了 V/site（主页文案、install-mac.sh、verify 页）时用它，取代 PUBREL 的 `site-only.sh` 和 HOTFIX1 的手工流程。不构建、不签名、**不读私钥**，不碰信封和 index。

```bash
$R/dev-release.sh site --channel rc --dry-run   # 用 V/site 与镜像目录两个频道的线上信封 build，打印对线上主页的 diff；什么都不写、不连 VM
$R/dev-release.sh site --channel rc             # 发布（owner 看过 dry-run 的 diff 后）
$R/dev-release.sh site --channel rc --until rehearse   # 演练完停下；之后 --resume publish-vm --channel rc
```

- 计划 `stage rehearse publish-vm`（`plan_for site`）。主页只有一个，`--channel`（续跑也要给）只决定版本取哪个频道：镜像目录里该频道线上 `index.json` 的版本（`live_index_version`），只用来给 run 命名和 `promote --confirm`；给了 `--version` 就必须等于它。运行目录 `sessions/<UTC>-286-site-<频道>-<版本>-<hex>`，日志 `raw/` 同名；不更新 `state/`。
- **stage --site-only**（`lib/steps/stage.sh`）：
  1. `W/source/` ← 发布提交（HEAD，要求干净、detached、= `--commit`、有本地门禁的有效签名结果）的 `apps/site/`、`tools/release/lib/envelope.mjs`、`packages/contract/src/`（`git archive` 这三个路径；build.mjs 内联 site/segfetch.sh；envelope.mjs 的验签与 build.mjs 的版本准入在 `packages/contract/src`；rehearse/publish-vm 用这份 envelope.mjs 验签），提交写 `W/source-commit.txt`，指纹写 `W/source-files.sha256`。`SITE_V` 可换成一个同样结构的树（测试用）。
  2. VM 的主页文件（`pub_ssh status --json` 的 `.site`）必须与镜像目录相同，否则停（publish-vm 只比较频道，不比较主页）。
  3. `stage.mjs site`：build.mjs 用镜像目录里 release、rc 的线上客户端信封（mac、Linux 与 Windows 客户端、android，按读取规则选）build（build.mjs 用 `DIST_PUBKEY` 验签；rc 没有线上 mac 信封就拒绝），逐个与线上 `site/<path>` 比较，**只把变了的和新增的**放进 `W/channel/upload`；`plan.json` 写 `siteOnly`、`changed/added/unchanged/remove/liveOnly`：线上有、这次不再生成的文件里，pf-channel 发布过的（镜像目录 ledger 里该路径最后一行是磁盘上这份字节的写入）进 `remove`（`export-v02/` 下以 sha256 命名的导出 skill 除外：老版本主机的「数据迁移」提示词还指着它，一律留在线上，算 `liveOnly`），由本次 promote 最后删除（PROMOTE.json 的 `remove`；内容留在 `pointers/`，`revert --snapshot` 能还原；dev.31 起）；其余（provision 的占位页、手放的文件）是 `liveOnly`，不删。只删不传也是一次发布。
  4. `site_only_guard`（lib/common.sh）、`W/channel/site.diff`（`diff -u` 线上 → 新）。没有变化：写 `W/channel/noop`，运行在 stage 之后以 0 结束，不上传、不 promote、不存快照。
- **拒绝非主页条目**：dev-release.sh 在 rehearse 和 publish-vm 之前都先跑 `site_only_guard W/channel`：plan.json 的 `files` 必须为空、指针只能是 `site/<path>`；PROMOTE.json 的条目与之相同；`upload/` 里只有 PROMOTE.json 与 `files/site/**` 的普通文件。不符就记 rc 1，原因在该步日志里，VM 不动。
- rehearse、publish-vm 是常规的同一两步。publish-vm 把发布前的 VM 状态存成 `mirror/snapshots/<run>.json`；`W/handoff.md` 是本次摘要（上传/未变/删除/只在线上的文件、各步 rc、快照与回退命令）；公网后检查另核对删掉的文件答 404。
- **回退**：`W/handoff.md` 里的两行 `revert --snapshot`（VM、镜像目录各一次），主页文件回到发布前，频道指针不变。
- dry-run 打印的 diff 对的是镜像目录；实跑另外核对 VM = 镜像目录。
- 主页里的下载链接、版本、sha256 都来自线上信封；要换 Mac/Android 版本就是一次正常发布（bundle/full），不是 site。
- 测试：`test/channel/stage-test.sh`（`stage.mjs site`）、`test/channel/pipeline-test.sh` 末段（fake VM 上的 dry-run、发布、无变化、快照回退、拒绝非主页、主页不再生成的文件被删并能回退）、`test/run-tests.sh`（计划、`site_only_guard`、参数）。测试用 `RELEASE_SESSIONS`、`RELEASE_RAW`、`RELEASE_RUN_LOCK` 把运行目录和锁放进临时目录。

## 发布演练（--rehearsal）

`dev-release.sh full --rehearsal --version V --min-client V [--commit SHA] [--until STEP] [--keep-going]` 把整条发布流程跑到 rehearse 为止，不碰线上：

- **频道与密钥**：只发 `test` 频道（`--channel` 不给，或给 `test`），签名用运行开始时在 `W/rehearsal-key/` 里新生成的一次性 Ed25519 密钥（0600）。发布私钥（配置的 `PF_RELEASE_SIGNING_KEY`）全程不读：Bundle、信封、扫描都用 `DIST_KEY`，演练时它就是一次性密钥。主机镜像的 channel.json 与 `test-in-image.sh --key-id` 用一次性公钥的 key id；test 频道不上传公钥文件（pf-channel 只服务 `dl/keys/dev.pem`）。演练签出的东西用的是 test 频道和陌生的 key id，任何主机都不会接受。
- **步骤**：`rehearsal_plan full` = full 的计划到 rehearse 为止，再加 docker-restore、secret-scan；没有 publish-vm、prune-vm、handoff。preflight 不问 VM、不查线上证书，安全门 5（vm-check）记 SKIP；门 2 的锚点是一次性公钥本身，Mac 应用在代码里钉的是 dev 公钥，单独按 dev 公钥核对。
- **收尾**：不管成败，退出时（EXIT trap）本次取过 Docker 基线、而 docker-restore 还没通过的，就跑一次 docker-restore（日志 `L/steps/rehearsal-restore.log`；演练还会删掉本次的主机镜像标签），然后删掉一次性私钥。
- **发布状态与制品**：读 `W/state`、`W/artifacts` 两份副本（能硬链接就硬链接，否则复制）。演练写进去的东西（扫描缓存、新 level 第一次构建出的 B）不会成为下一次发布的输入；发布状态（`last-release.env` 等）不变。
- **命名与续跑**：运行目录叫 `<UTC>-286-rh-<tag>-<hex>`，Docker 前缀是 `pf286-rh-<tag>-`，发布的 `--resume` 找不到它们；演练不续跑（`--resume` 被拒），每次从头跑。
- 失败时只打印失败的步骤和日志，不写 handoff。



## 失败了怎么续跑

1. 终端会打印失败的步骤、日志尾部，以及续跑命令。`W/handoff.md` 会标出「未完成」。
2. 修好问题后，执行 `dev-release.sh <mode> --version <v> --resume <step>`。脚本会找到该版本最新的运行目录（也可以用 `RUN_DIR=...` 指定），并检查前面各步最近一次的退出码是否都为 0，再从 `<step>` 往后跑。
3. 续跑沿用该次运行记录的频道、`--commit` 和上次发布状态（`W/release.env`）；续跑可以另给 `--commit`（移动发布 worktree 之后）。
4. 冻结之后的续跑要求 HEAD 仍是冻结的提交，或与它只差 `tools/release/**`（见「发布 worktree」）；改了产品代码就提交、移动发布 worktree，从 `freeze` 续跑（会重建快照，之后各步全部重跑），或者干脆新开一次运行。
5. verify 失败只需重跑失败的子项：`--resume verify --only a,b`（见「verify 只重跑失败项」）。
6. 发布做到一半时，从 `publish-vm` 续跑即可：字节相同的会自动跳过（publish-vm 失败已回退时 exit 10，从 publish-vm 续跑补齐）。

`W/steps.tsv` 每步一行，列为 step、rc、started、ended、log，只追加。同一步以最后一行为准。

## 发布状态（STATE_DIR，发布配置的 PF_RELEASE_STATE_DIR）

- `last-release.env`：上次发布（不分频道）的版本、模式、运行目录、提交（`LAST_COMMIT`；dev.28 及以前没有，freeze 就不比较）、频道（`LAST_CHANNEL`）。`dev-publish` 不读也不写它。
- `releases.tsv`：发布历史，列为版本、模式、时间、W、指纹、提交（第 6 列 dev.29 起才有）。
- 门禁记录与签名结果不在这里，在发布数据目录的 `gate-records/`（见「本地门禁的记录与签名结果」）。
- `scan-cache/`：安全门 1 的扫描缓存（`<扫描器 sha>/<公钥 SPKI sha>/seg-*.jsonl`，只有类别、成员路径、匹配摘要）；扫描器一改、换密钥，旧缓存自动不用；删掉只会让下一次扫描变慢。
- kit 进 monorepo（dev.29）时这个目录要搬到仓库外（例如发布数据目录下的 `state/`），改配置里的一行。

## 目录

- `dev-release.sh`：入口，负责参数、运行目录、步骤循环、steps.tsv、续跑和锁。
- `dev-packages.sh <提交>`：在本 checkout（HEAD 就是这个提交、干净）打出 `dev-publish --from` 要的全部产物：三个主机包、三个桌面客户端、安卓应用和共享 AIHub，同一个版本号；写到 `raw/` 下的新目录，末行 `OUT-READY <版本> <目录>`。
- `lib/config.sh`：读仓库外的发布配置（见「发布配置」）；`config/release.env.example`：只有占位符的模板。
- `lib/common.sh`：把配置映射成 kit 的变量、常量（名字、频道）、纯函数、dry-run 感知的执行器、签名与扫描函数、看门狗（`run_watched`、`step_limits`）、`keep_going_step`。
- `lib/aihub-build.sh`：不读发布配置的共享 AIHub 库（`ARCHES`、`aihub_kit`、`sql_frozen`、`released_versions`、`shipped_revs`、`aihub_image_ok`、`aihub_items`、`aihub_deploy_package`、`aihub_build_images`）与 dry-run 执行器；`common.sh`、`lib/steps/aihub.sh` 与 `tools/dev-build.sh aihub` 共用。
- `lib/gates/`：安全门 gates 的脚本：`secret-scan.py`（扫描、缓存、`--self-test`、`--fuzz`）、`secret-allow.tsv`（白名单）、`trust-chain.py`、`envelopes.mjs`。
- `precheck.sh`：冻结前对 checkout 跑 kit 的检查（见「冻结前检查」）；本地门禁的 G8 在快照上跑它。
- `lib/steps/<step>.sh`：各步骤。
- `lib/verify-items.sh`：verify 的各项（`VERIFY_ITEMS`）、命令（`verify_item`、`sub`）与输入（`verify_inputs`、`verify_hits`、`verify_diff_hits`），verify 步骤与本地门禁的 G8 共用；common.sh 会 source 它。
- `lib/smoke/`：host-smoke（`host-smoke.sh` 编排、`host-smoke.ts` 驱动、`host-smoke/` 的容器 Dockerfile 与 Tailscale 替身）、安卓冒烟、Mac 核对（`verify-mac.py`，`--static` 只查客户端构建；它只看该有、不该有的短标记，行为由 `apps/desktop/test` 测）。来源见 `SOURCES.txt`。<br>**这些脚本里的功能断言随功能演进，要在这里修改，不改流程。**
- `lib/dev-mac-minos.mjs`、`lib/render-dev-installer.mjs`、`lib/client-package-check.mjs`、`lib/content-digest.mjs`：`dev-publish` 从 DMG 读 Mac 应用的最低 macOS 并渲染 `install-mac-dev.sh`；`client-package-check.mjs` 在交付前检查 DMG、Linux tar.gz 与 Windows 安装程序的外层（含 `app.asar.unpacked`）和 `app.asar` 内实际条目没有 `.node`，且 `app.asar` 存在可读（`dev-build.sh client` 也调用同一检查器）；`content-digest.mjs` 计算六个系列的规范化内容摘要（主机 tar 去 version/commit 字面量、Linux tar 去 `resources/release.json` 的 version、Windows 安装程序拆出里面的 `app-64.7z` 再去 `resources/release.json` 的 version、Mac DMG 去 HFS+ 时间/CodeResources/`release.json` version/Mach-O 签名尾，复用 `client-package-check.mjs` 的 DMG 抽取；Android 取源码快照逐文件清单与 `certSha256`，不解析 APK/dex；AIHub 取两架构不带版本号的 `cmd/aihub` 构建、`deploy/Dockerfile` 与部署包除 `released-versions` 外的逐文件清单；模式只取可执行位，文件记 0755/0644、目录记 0755，AIHub 构建用源码 `go.mod` 钉住的 Go 工具链），侧车与 `dev-publish` 选择都用它。
- `lib/android-source.sh`：`android_snapshot` 生成安卓源码快照（排除构建产物、带 `build/tsbridge/` 的 AAR）；`android-pin.sh`、安卓冒烟、`dev-build.sh android` 共用。安卓冒烟与 `dev-publish` 的同源重建用 `tools/android-env.sh` 的工具（新机器先跑一次 `tools/android-env.sh install`），按 `--offline` 构建，依赖取自 `dev-build.sh android` 下好的缓存。
- `lib/envelope.mjs`：频道单文件信封 `{key, payload, signature}` 的签名、验签与 key id（`key-id`、`sign`、`verify` 三个子命令，私钥只从 stdin 读）。验签只有一份实现：`packages/contract/src/envelope.ts`（格式和规则写在它的文件头，客户端也用它；向量 `conformance/tables/envelope-vectors.json`），envelope.mjs 只用 Node 的 Ed25519 包一层，所以运行它的树要带上 `packages/contract/src`。stage.mjs、rehearse、publish-vm、门 2、`vm/vm-check.sh`、`native-envelope.mjs` 和主页的 build.mjs 都用它；冻结后用 `W/source/` 里的那份。测试 `test/envelope.test.mjs`（kit 自测里跑）。
- `native-envelope.mjs`：原生主机信封的签名与验签（`sign` 的私钥只从 stdin 读；`verify` 核对 key id、频道、版本、平台、`minClient`，再用 `readNativeRelease` 比对整包摘要与 `.release.json`）。package 与 bundle-check 调它，`common.sh` 的 `live_native` 用它验镜像目录里线上的原生 tar。
- `lib/run-desktop-smoke.sh`：Electron 冒烟 test:desktop（source 和 packaged 两种模式；source 模式把 client 复制成同样的仓库布局：`apps/desktop`、根 `node_modules` 与 `tsconfig.base.json` 的链接或副本）；缺 `node_modules/electron/dist/electron` 时说明缺的文件并失败。
- `lib/templates/UPGRADE.md`：Mac 包的升级说明模板。
- `test/run-tests.sh`：只用合成发布配置，使用仓库内已公开的频道公钥针脚和临时生成的测试签名密钥，不读取默认 `release.env`。PATH 里放了假 docker；也跑 `test/channel/`（含 `dev-channel-test.sh`）和 `envelope.test.mjs`。要 `jq`、`caddy`（2.10）、`rsync`、`zstd` 在 PATH 上。`test/docker-restore-test.sh` 单独用假 docker 核对 docker-restore 的七种基线情况。`test/secret-scan-test.sh` 用现场生成的一次性私钥核对 secret-scan：在演练自己的 `rehearsal-key/` 里不算泄漏，进了日志就报。`test/repo-checks.sh`：只读仓库文件的几项（按项输入的守护用例 `test/inputs-reach.mjs`，见「按项复用」；`release_check=` 声明、版本规则的生成产物、kit 里没有本机路径），不要发布配置，由门禁的 Q 跑（`Q.repo-checks`），自测不跑它；票改到相关路径时合并前就跑（`tools/gate/quick.sh`）。门禁跑自测时盖住 `apps/desktop/test` 和 `apps/station/test`（KIT 组），要读这两个目录的检查只能放这里。
- `vm/`：分发 VM 的 kit（provision.sh、vm-check.sh、restore-from-mirror.sh（dev.31：从镜像目录重建新 VM 的频道）、files/ 里的 pf-channel、pf-channel-ssh、pf-vm-selfcheck 与 pf-vm-check.{service.tmpl,timer}（dev.31：VM 每日自检）、remote-restore.sh、lib/stage.mjs：`build` 常规上传、`site` 只发主页、`retain`、`verify-tree`，lib/root-ssh.sh：root 的 ssh 只信钉住的主机公钥），见 `vm/PROVISION.md`。
- 制品存档不在本目录，在频道任务目录的 `artifacts/`：`node/<版本>/<平台>/`（runtime.json 钉住的 Node）、`android/<版本>/`（该版本要发的 APK 与 `android.json`）。
- 某个版本要随发布带上 Android APK（client、full 会发，dev-publish 用 `--apps android` 点名时会发；dev-publish 的 stage 自动调用）：发布前执行 `lib/android-pin.sh <APK> <版本> <交付方给的 sha256> <构建它的 V/android 目录>`。**第 4 个参数必须给**：client/full 的 preflight 要求 `android.json` 有 `sourceSha256` 且 `android-src.tar.gz` 在（android-smoke 用它重建核对并构建 x86_64 冒烟包）；同一 APK 与同一源码快照重复 pin 时保留已有存档，便于 `--resume stage` 重入。它从 APK 本身读 versionCode、versionName、minSdk、native-code（只收 arm64-v8a）和签名证书，并从第 4 个参数的 `app/build.gradle.kts` 读唯一一行 `val minHost = "<版本>"`（APK 配对所需的最低主机 Bundle，写成 `android.json` 与 android 信封的 `minHost`，主页据此显示「主机需 … 或更新」；读不出就拒绝），把 APK 复制成 `artifacts/android/<版本>/polyforge-android-<版本>+<versionCode>-arm64.apk` 并写 `android.json`。stage 每次都核对 sha256 和大小，再作为本次频道的 android 条目发布（频道版本 = 发布版本）。存档按版本分目录，下一个版本不会重复发同一个 APK。
- 依赖不在本目录，在频道任务目录的 `deps/`（见下）。

检查命令：`shellcheck -x -P SCRIPTDIR -s bash dev-release.sh precheck.sh lib/*.sh lib/steps/*.sh test/*.sh test/channel/*.sh vm/*.sh vm/files/remote-provision.sh vm/lib/*.sh`、`shellcheck -s sh vm/files/pf-channel-ssh`；`bash test/run-tests.sh`。

## 外部依赖与已知风险

- **deps/**（`$PF_RELEASE_DATA_DIR/deps/`）：都是从原位置 `cp -a` 复制来的，sha256 已与原件逐文件核对：Playwright 浏览器、GTK 与 linux-libs、rcodesign、DMG 工具、certutil（trust-tools）。`SHA256SUMS` 和 `SYMLINKS.txt` 覆盖这些文件；`SOURCES.tsv` 记录每项来自哪里。脚本只从 deps/ 读取（lib/common.sh），preflight 每次都会核对 sha 和符号链接。不再读的旧夹具（Kiri 运行时归档 `kiri/`、对外访问 e2e 的 Tailscale 镜像与 Headscale 等）可以从 deps/ 删掉，同时改 `SHA256SUMS`、`SYMLINKS.txt`。
- package 前要求快照指纹不变。如果测试在快照里写了 node_modules、out、.cache、test-results（与 `apps/desktop/release`）以外的文件，这一步会失败，并给出漂移清单 `W/snapshot-drift.txt`。
- host-smoke 要能拉 `ubuntu:24.04` 与 apt 源（无特权容器，无 systemd、无 sudo）；客户端只从开发频道安装开发版主机，所以它验的是同一提交出包流程打出的开发版包（本地 HTTP 频道），不是发布字节本身（发布字节由 bundle-check 与 gates 核对）。
- Mac、WSL2、Linux 与 Windows 客户端的桌面不在门禁里：每次发布按 `apps/TESTING-real-devices.md` 走一遍真机清单。
