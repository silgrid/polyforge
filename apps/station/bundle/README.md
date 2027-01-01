# 工作站 Bundle

## 原生主机 tar

主机包由 `native-package.mjs` 打出，它的输入检查与 station 文件清单在 `package.mjs`（见下文「输入」）。包里不带镜像、git 或 Python 运行时；阶段 A 的终端与 workflow 仍用系统 Python。

从仓库根目录运行，准备 Node 24、GNU tar 和根目录 npm 依赖。`--pf-artifact`、`--runtime`、`--web` 的输入布局见下文；pf 的构建戳须与 `--version` 一致，并含提交 SHA。`--hostop` 指向由 HOSTOP 构建的自包含 `hostop.mjs`，不接受源码目录。`--min-client` 是该包声明的兼容下限，由调用方指定。两个平台都须 `--tailscale DIR`（见下文「输入」）：Linux 用 `tailscale.json` 钉住的官方发布，darwin 用同版本模块源码构建的产物。

```sh
node apps/station/bundle/native-package.mjs --unsigned --arch amd64 \
  --version "$version" --min-client "$min_client" --pf-artifact "$artifact" \
  --runtime "$runtime" --tailscale "$tailscale" --web "$web" \
  --hostop "$hostop" --out "$out"
```

默认目标系统为 Linux，支持 `amd64` 和 `arm64`；交叉打 Darwin 时传 `--os darwin --arch arm64`。Darwin 的 `--pf-artifact` 另须包含真实的 `pf-pty`，打入 `bin/pf-pty`。

每次输出 `polyforge-host-<版本>-<系统>-<架构>.tar` 和同名 `.sha256`（`sha256sum -c` 格式，含 basename）。tar 是版本根本身，无外层目录。成员是普通文件，按字节序，固定时间、属主和模式；打包前核对必备文件都在。`.release.json` 带 `version`、`platform`（`linux/amd64`、`linux/arm64` 或 `darwin/arm64`）、`commit` 和 `minClient`。下载方核对整包摘要后，在私有暂存目录解包，将 `source: {type, sha256}` 合并进安装记录，再原子改名；包内的 `.release.json` 本身不是已安装的标志。`readNativeRelease(path, expectedSha256)` 比对整包摘要后读出 `.release.json`；调用方核对所选版本和平台。SHA256 不代替频道签名或可信 SSH。

| 路径 | 消费方 |
|---|---|
| `bin/pf`、`bin/pf.mjs`、`runtime/bin/node` | 安装后的 pf 入口用绝对路径调用包的 pf wrapper，wrapper 始终用同包 Node；`pf aihub` 找 `station/aihub/aihub` |
| `station/station.mjs`、`package.json`、`aihub/`、`adapters/`、`engine/`、`pi-extensions/`、`skills/` | station 直接用包内 Node 启动；适配器、Pi 扩展与 skill 保持相对路径，不依赖 `node_modules` |
| `hostop/hostop.mjs` | 客户端用版本目录的 `runtime/bin/node` 运行，不能从 station 拉起 |
| `tailscale/tailscale`、`tailscale/tailscaled`、`tailscale/LICENSE` | 主机自带的 Tailscale 节点程序：Mac 本机主机的看管器运行 `tailscaled`，`tailscale` CLI 做 Serve 与登录；Linux 主机不运行节点，包里仍带这三个文件（hostop 预检要求它们都在，将来需要时再用）。发布工具对 Linux 按 `tailscale.json` 的钉值取官方发布，对 darwin 用同版本模块源码构建（`tools/release/lib/common.sh` 的 `tailscale_source_dir`） |
| `web/`、`workflows/` | station 的页面资源和内置工作流；`workflows/_butler/{common,ticket}.md` 是票管家的两份手册 |
| `bin/pf-pty`（仅 Darwin） | 原生站点网页终端的 Go PTY 助手，随站点源码一同构建（须支持 `--cwd-fd=3`） |

包里没有 systemd unit、sudoers 或 root-setup：`hostop/hostop.mjs` 的子命令是
`install`、`upgrade`、`rollback`、`uninstall`、`aihub-restore`/`aihub-delete`/`aihub-clear`、
`readdress`、`request`、`supervise`、`status`、`start-host`；主机看管进程由客户端经 SSH 从
`current` 用 `setsid`/`nohup` 拉起 `supervise`，启动的始终是 `current` 指向的版本，看管进程的文件与日志
在 `<状态>/host/`（见 [配置参考](../../../docs/reference/config.md#native-linux-station)）。

开发版运行 `tools/dev-build.sh host --min-client <版本>`；可指定 `--version X.Y.Z-dev.YYYYMMDD.N`（固定版本，多平台出包时用同一个号）、`--arch amd64|arm64`、`--base-version <版本>`（默认 HEAD 最近的版本 tag）、`--hostop <文件>`（默认调用仓库里的 hostop 构建）和 `--runtime-tarball <文件>`（省去下载，仍核对 `runtime.json` 的 SHA256）。它在当前 checkout 构建，不安装服务；提交字段是 HEAD，`workflows/` 与 skills 取自该提交。Linux 目标按 `tailscale.json` 的钉值下载并核对 pkgs.tailscale.com 的归档与 LICENSE（与发布工具同一条钉值）；darwin 目标用同版本的 `tailscale.com` 模块源码交叉构建 `tailscale` 与 `tailscaled`（`-tags ts_omit_logtail -trimpath`，与发布工具同一构建），LICENSE 取自该模块源码。产物写入 `~/.polyforge/dev-builds/host/`，版本为 `X.Y.Z-dev.YYYYMMDD.N`；默认读公网开发频道当天已有最大 N 再加 1（频道读不到从 1 起），一次出多平台发布产物时先用一个版本再以 `--version` 固定。tar 先写成 `.partial`，再写 `.sha256`，最后改名；每个目标系统保留最新三对开发版。客户端开发版由 `tools/dev-build.sh client` 出（见 `tools/release/README.md`）。

在 Linux 构建机上给上述开发版命令加 `--os darwin --arch arm64 --pf-pty <文件> --runtime-tarball <文件>`：AIHub 以 `GOOS=darwin CGO_ENABLED=0` 交叉编译，PTY 由调用方提供，Node 使用本地 `node-v<版本>-darwin-arm64.tar.gz`。开发入口按 `runtime.json` 的 `sha256.darwin-arm64` 校验官方归档，不自动下载。完整构建还需真实 Darwin PTY 助手。Mac 安装和签名发版不由此入口提供。

本地测试：`node --test apps/station/bundle/native-package.test.mjs apps/station/bundle/package.test.mjs apps/station/bundle/build-station.test.mjs`（需要仓库根的依赖；`package.test.mjs` 从解出的包起一次 station，本地 HTTP，在网络命名空间里跑）。

## 输入（package.mjs）

从仓库根运行，需要 Node 24 和仓库根的依赖（`npm ci`：station 用 esbuild 打包）。先在 `apps/desktop/` 运行 `npm run build:web`，生成页面；再为每个平台准备一个 `pf-artifact/` 和一个 `runtime/`：

```text
pf-artifact/
├── pf                  TS pf：`npm run build:pf` 打出的单文件 JS（各平台同一份字节），进包成为 `bin/pf.mjs`
├── aihub               内置 AIHub：本平台的 Go 静态程序（`CGO_ENABLED=0 GOOS=<os> GOARCH=<arch> go build ./cmd/aihub`）
├── workflows/          构建它们的同一提交的 workflows/（必须有 `_shared/` 和至少一个 `<lane>/LANE.md`）
└── skills/
    ├── polyforge/      同一提交的 skills/polyforge/（必须含 SKILL.md）
    ├── output-format/  同一提交的 skills/output-format/（必须含 SKILL.md）
    ├── lane-authoring/ 同一提交的 skills/lane-authoring/（必须含 SKILL.md）
    ├── ticket-talk/    同一提交的 skills/ticket-talk/（必须含 SKILL.md）
    ├── polyforge-feedback/  同一提交的 skills/polyforge-feedback/（必须含 SKILL.md）
    ├── project-onboarding/  同一提交的 skills/project-onboarding/（必须含 SKILL.md）
    ├── agent-authoring/  同一提交的 skills/agent-authoring/（必须含 SKILL.md）
    ├── skill-authoring/  同一提交的 skills/skill-authoring/（必须含 SKILL.md）
    └── automation-authoring/  同一提交的 skills/automation-authoring/（必须含 SKILL.md）

runtime/                本平台的 Node：nodejs.org 官方归档里的 bin/node 与 LICENSE，别的都不要
├── bin/node
└── LICENSE

tailscale/                主机自带的 Tailscale 节点：Linux 用 pkgs.tailscale.com 官方归档里的 tailscale 与 tailscaled，加同版本的
                          LICENSE；darwin 用同版本 tailscale.com 模块源码构建的两个二进制与模块里的 LICENSE。别的都不要
├── tailscale
├── tailscaled
└── LICENSE
```

Node 的版本和各平台归档的 sha256 钉在 `runtime.json`；Tailscale 的版本、两个 Linux 架构归档与 LICENSE 的 sha256 钉在 `tailscale.json`（版本与 `apps/android/tsbridge/go.mod` 的 `tailscale.com` 模块同升，发布工具的 `tailscale_dir` 与 `tools/dev-build.sh` 都按它下载并核对；darwin 无钉值，`tailscale_source_dir` 用该版本的模块源码构建，版本即钉值）。

- `pf`：不能是 ELF，必须通过 `node --check`；打包器运行一次 `pf --json version`，取它的 version 和 commit 给 station 盖戳。`bin/pf` 不来自制品：打包器写入固定的 sh 包装（`PF_WRAPPER`），按 `$0` 找到版本目录，用同包的 `runtime/bin/node` 运行旁边的 `pf.mjs`；`$0` 不是以 `/bin/pf` 结尾的绝对路径时退出 70。
- 内置工作流直接从 Bundle 的 `workflows/` 读，只读；换包重启就是新的。
- station 由打包器当场构建（`build-station.mjs`）：esbuild 把 `apps/station/src/src.ts` 连同引擎和全部 `@polyforge/*` 包打成 `station/station.mjs`，只依赖 `node:` 内置模块。也可以单独构建：`node apps/station/bundle/build-station.mjs --out DIR [--version V] [--commit C]`。产物与在哪个目录构建无关：esbuild 以仓库根为工作目录，模块注释只写相对仓库根的路径。
- station 旁的文件（`stationEntries`）：`station/package.json`（取自 `apps/station/package.json`，`type: module` 给 Pi 扩展的 TypeScript 用）；`packages/session/src/adapters/*.{mjs,py}`（station 按路径交给 node 或 pi 加载，只能 import `node:` 模块或彼此）；`station/engine/script-run.ts`（station 另起一个 node 用它跑工作流的脚本步骤）；`station/pi-extensions/`：`packages/session/src/pi-extensions/` 整棵树，去掉 `test/` 目录和 `*.test.ts`/`*.spec.ts`，其余文件只能是 `.ts` 或 `.md`。`station.mjs` 里每个 service、session 适配器或工作流引擎模块的 `import.meta.url` 仍指向它在 `station/` 下原来的位置，所以这些按路径打开的文件留在原处。
- 页面：`web/index.html` 和 `web/assets/` 下的 Vite 资源（扩展名白名单，必须有 JavaScript）。

pf 的 skill（polyforge、output-format、lane-authoring、ticket-talk、polyforge-feedback、project-onboarding、agent-authoring、skill-authoring、automation-authoring）和 Pi 扩展只在包里。station 每次启动时，把 `station/skills/<名字>` 链接到 `~/.claude/skills/<名字>`、`~/.pi/agent/skills/<名字>` 和 `~/.agents/skills/<名字>`：目标已经是运维自己的目录，或者是指向别处的链接时，不替换，并在设置 → Polyforge → Cells 给出提示；新包不再带某个 skill 时，station 删掉自己为它建的链接，运维自己的不动。Pi 扩展只在原生 Pi 会话里用 `pi -e station/pi-extensions/<id>/index.ts` 加载，随版本一起切换和回退。
